package telegram

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Бот, у которого Bot API сначала недоступен, должен дождаться его и
// подключиться сам - как после перезагрузки сервера без DNS.
func TestRunRetriesUntilAPIAvailable(t *testing.T) {
	var getMeCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			if getMeCalls.Add(1) < 3 {
				http.Error(w, "unavailable", http.StatusBadGateway)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"result":{"username":"TestBot"}}`))
		case strings.HasSuffix(r.URL.Path, "/getUpdates"):
			select {
			case <-r.Context().Done():
			case <-time.After(50 * time.Millisecond):
			}
			_, _ = w.Write([]byte(`{"ok":true,"result":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	b := New("123:secret")
	b.apiBase = srv.URL
	b.backoffMin = 5 * time.Millisecond
	b.backoffMax = 20 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		b.Run(ctx)
		close(done)
	}()

	deadline := time.Now().Add(3 * time.Second)
	for b.Username() == "" && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := b.Username(); got != "TestBot" {
		t.Fatalf("Username() = %q after retries, want TestBot", got)
	}
	if n := getMeCalls.Load(); n != 3 {
		t.Errorf("getMe called %d times, want 3", n)
	}
	if link := b.DeepLink("abc"); link != "https://t.me/TestBot?start=abc" {
		t.Errorf("DeepLink = %q", link)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop after context cancel")
	}
}

// Ошибка сети не должна выносить токен бота в логи.
func TestCallRedactsToken(t *testing.T) {
	b := New("123:supersecret")
	b.apiBase = "http://127.0.0.1:1" // порт закрыт - ошибка соединения
	err := b.call(context.Background(), "getMe", map[string]any{}, nil)
	if err == nil {
		t.Fatal("call() = nil, want connection error")
	}
	if strings.Contains(err.Error(), "supersecret") {
		t.Errorf("error leaks token: %v", err)
	}
	if !strings.Contains(err.Error(), "<token>") {
		t.Errorf("error = %v, want redacted URL", err)
	}
}
