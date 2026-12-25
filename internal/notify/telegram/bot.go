// Package telegram — минимальный клиент Bot API на стандартной библиотеке:
// long polling за /start <token> и отправка сообщений. Публичный URL для
// вебхука не нужен.
package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// StartHandler обрабатывает «/start <payload>» и возвращает текст ответа.
type StartHandler func(ctx context.Context, payload string, chatID int64) string

// Пауза между попытками подключиться к Bot API при старте: растёт от
// startBackoffMin до startBackoffMax.
const (
	startBackoffMin = time.Second
	startBackoffMax = 5 * time.Minute
)

// Bot — Telegram-бот.
type Bot struct {
	token  string
	client *http.Client
	// apiBase — адрес Bot API; в тестах подменяется локальным сервером.
	apiBase string
	// username пишет горутина Run, читают обработчики HTTP - поэтому атомарно.
	username atomic.Pointer[string]
	// backoffMin, backoffMax — паузы между попытками старта (в тестах короче).
	backoffMin, backoffMax time.Duration
	// OnStart вызывается на каждое /start с непустым аргументом.
	OnStart StartHandler
}

// New builds a Bot; username заполняется в Run через getMe.
func New(token string) *Bot {
	return &Bot{
		token:      token,
		client:     &http.Client{Timeout: 45 * time.Second},
		apiBase:    "https://api.telegram.org",
		backoffMin: startBackoffMin,
		backoffMax: startBackoffMax,
	}
}

// Username — @имя бота без «@» (пусто до успешного getMe).
func (b *Bot) Username() string {
	if u := b.username.Load(); u != nil {
		return *u
	}
	return ""
}

// DeepLink — ссылка, по которой клиент открывает бота с payload.
func (b *Bot) DeepLink(payload string) string {
	if b == nil || b.Username() == "" {
		return ""
	}
	return "https://t.me/" + b.Username() + "?start=" + url.QueryEscape(payload)
}

type apiResponse struct {
	OK          bool            `json:"ok"`
	Description string          `json:"description"`
	Result      json.RawMessage `json:"result"`
}

func (b *Bot) call(ctx context.Context, method string, params any, out any) error {
	body, err := json.Marshal(params)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		b.apiBase+"/bot"+b.token+"/"+method, bytes.NewReader(body))
	if err != nil {
		return b.redact(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.client.Do(req)
	if err != nil {
		// Ошибка сети содержит URL запроса, а в нём токен бота - в логи он
		// попадать не должен.
		return b.redact(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	var ar apiResponse
	if err := json.Unmarshal(data, &ar); err != nil {
		return fmt.Errorf("telegram: bad response: %w", err)
	}
	if !ar.OK {
		return fmt.Errorf("telegram: %s", ar.Description)
	}
	if out != nil {
		return json.Unmarshal(ar.Result, out)
	}
	return nil
}

// SendChat отправляет текст в чат.
func (b *Bot) SendChat(ctx context.Context, chatID int64, text string) error {
	return b.call(ctx, "sendMessage", map[string]any{
		"chat_id":                  chatID,
		"text":                     text,
		"disable_web_page_preview": true,
	}, nil)
}

type update struct {
	UpdateID int64 `json:"update_id"`
	Message  *struct {
		Text string `json:"text"`
		Chat struct {
			ID int64 `json:"id"`
		} `json:"chat"`
	} `json:"message"`
}

// redact убирает токен бота из текста ошибки.
func (b *Bot) redact(err error) error {
	if b.token == "" || !strings.Contains(err.Error(), b.token) {
		return err
	}
	return errors.New(strings.ReplaceAll(err.Error(), b.token, "<token>"))
}

// Run подключается к Bot API (getMe) и крутит long polling до отмены ctx.
// Запускать в отдельной горутине. Пока сети нет - например, сразу после
// перезагрузки сервера, когда DNS ещё не отвечает, - бот не сдаётся, а
// повторяет попытку с растущей паузой. Ошибки сети в polling тоже не
// останавливают бота.
func (b *Bot) Run(ctx context.Context) {
	backoff := b.backoffMin
	for attempt := 1; ctx.Err() == nil; attempt++ {
		var me struct {
			Username string `json:"username"`
		}
		err := b.call(ctx, "getMe", map[string]any{}, &me)
		if err == nil {
			b.username.Store(&me.Username)
			slog.Info("telegram bot started", "username", me.Username, "attempt", attempt)
			b.poll(ctx)
			return
		}
		if ctx.Err() != nil {
			return
		}
		slog.Warn("telegram bot: connect failed, will retry", "attempt", attempt, "retry_in", backoff.String(), "err", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, b.backoffMax)
	}
}

func (b *Bot) poll(ctx context.Context) {
	var offset int64
	backoff := time.Second
	for ctx.Err() == nil {
		var updates []update
		err := b.call(ctx, "getUpdates", map[string]any{
			"offset":          offset,
			"timeout":         30,
			"allowed_updates": []string{"message"},
		}, &updates)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			slog.Warn("telegram: getUpdates", "err", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			if backoff < 30*time.Second {
				backoff *= 2
			}
			continue
		}
		backoff = time.Second
		for _, u := range updates {
			offset = u.UpdateID + 1
			b.handle(ctx, u)
		}
	}
}

func (b *Bot) handle(ctx context.Context, u update) {
	if u.Message == nil {
		return
	}
	text := strings.TrimSpace(u.Message.Text)
	if !strings.HasPrefix(text, "/start") {
		return
	}
	payload := strings.TrimSpace(strings.TrimPrefix(text, "/start"))
	chatID := u.Message.Chat.ID
	reply := "Откройте ссылку «Получать уведомления в Telegram» на странице записи, чтобы привязать чат."
	if payload != "" && b.OnStart != nil {
		hctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		reply = b.OnStart(hctx, payload, chatID)
		cancel()
	}
	if reply == "" {
		return
	}
	sctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := b.SendChat(sctx, chatID, reply); err != nil {
		slog.Warn("telegram: reply", "chat", strconv.FormatInt(chatID, 10), "err", err)
	}
}

// ErrDisabled возвращается, когда бот не настроен.
var ErrDisabled = errors.New("telegram bot is disabled")
