package handlers

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"temart/internal/db/sqlc"
	"temart/internal/httpx"
	"temart/internal/middleware"
)

// ---------------------------------------------------------------------------
// Зубная карта (одонтограмма). Каждое сохранение — снимок всей карты; текущая
// карта — последний снимок (см. 0013_tooth_chart).
// ---------------------------------------------------------------------------

// Состояния зуба целиком. Порядок задаёт канонический вид массива.
var toothConditionOrder = []string{
	"pulpitis", "periodontitis", "crown", "post", "implant", "missing", "extract", "observe",
}

// Состояния поверхности и сами поверхности: M — медиальная, D — дистальная,
// O — жевательная (режущий край у передних), B — вестибулярная, L — оральная.
var (
	toothSurfaceConditions = map[string]bool{"caries": true, "filling": true}
	toothSurfaces          = map[string]bool{"M": true, "D": true, "O": true, "B": true, "L": true}
)

const maxChartNoteLen = 2000

// validTooth проверяет номер по FDI: постоянные 11–48, молочные 51–85.
func validTooth(n int) bool {
	q, i := n/10, n%10
	switch {
	case q >= 1 && q <= 4:
		return i >= 1 && i <= 8
	case q >= 5 && q <= 8:
		return i >= 1 && i <= 5
	}
	return false
}

// toothState — состояние одного зуба в снимке.
type toothState struct {
	Conditions []string          `json:"conditions"`
	Surfaces   map[string]string `json:"surfaces"`
}

func (s toothState) empty() bool { return len(s.Conditions) == 0 && len(s.Surfaces) == 0 }

// normalize проверяет состояние зуба и приводит его к каноническому виду:
// состояния без повторов и в фиксированном порядке, пустые поверхности убраны.
func (s *toothState) normalize(tooth string) error {
	seen := map[string]bool{}
	for _, c := range s.Conditions {
		if !slices.Contains(toothConditionOrder, c) {
			return httpx.NewError(http.StatusBadRequest, "неизвестное состояние зуба: "+c)
		}
		seen[c] = true
	}
	conds := make([]string, 0, len(seen))
	for _, c := range toothConditionOrder {
		if seen[c] {
			conds = append(conds, c)
		}
	}
	s.Conditions = conds

	surfaces := make(map[string]string, len(s.Surfaces))
	for k, c := range s.Surfaces {
		if !toothSurfaces[k] {
			return httpx.NewError(http.StatusBadRequest, "неизвестная поверхность зуба: "+k)
		}
		if c == "" {
			continue
		}
		if !toothSurfaceConditions[c] {
			return httpx.NewError(http.StatusBadRequest, "неизвестное состояние поверхности: "+c)
		}
		surfaces[k] = c
	}
	s.Surfaces = surfaces

	// Отсутствующему зубу нечего лечить: ни поверхностей, ни других состояний.
	if seen["missing"] && (len(conds) > 1 || len(surfaces) > 0) {
		return httpx.NewError(http.StatusBadRequest, "у отсутствующего зуба "+tooth+" не может быть других отметок")
	}
	return nil
}

type toothChartInput struct {
	Teeth map[string]toothState `json:"teeth"`
	Note  string                `json:"note"`
}

// normalize проверяет весь снимок: номера зубов, состояния; здоровые зубы из
// снимка убираются — их отсутствие и значит «здоров».
func (in *toothChartInput) normalize() error {
	teeth := make(map[string]toothState, len(in.Teeth))
	for key, st := range in.Teeth {
		n, err := strconv.Atoi(key)
		if err != nil || !validTooth(n) {
			return httpx.NewError(http.StatusBadRequest, "неверный номер зуба: "+key)
		}
		if err := st.normalize(key); err != nil {
			return err
		}
		if !st.empty() {
			teeth[strconv.Itoa(n)] = st
		}
	}
	in.Teeth = teeth
	in.Note = strings.TrimSpace(in.Note)
	if len([]rune(in.Note)) > maxChartNoteLen {
		return httpx.NewError(http.StatusBadRequest, "комментарий к зубной карте слишком длинный")
	}
	return nil
}

type toothChartDTO struct {
	ID            int64                 `json:"id"`
	Teeth         map[string]toothState `json:"teeth"`
	Note          string                `json:"note"`
	CreatedAt     string                `json:"created_at"`
	CreatedByName string                `json:"created_by_name"`
	ClinicName    string                `json:"clinic_name"`
	IsOwn         bool                  `json:"is_own"`
}

func toToothChartDTO(r sqlc.ListToothChartsRow) toothChartDTO {
	teeth := map[string]toothState{}
	_ = json.Unmarshal(r.Teeth, &teeth)
	for k, st := range teeth {
		if st.Conditions == nil {
			st.Conditions = []string{}
		}
		if st.Surfaces == nil {
			st.Surfaces = map[string]string{}
		}
		teeth[k] = st
	}
	return toothChartDTO{
		ID:            r.ID,
		Teeth:         teeth,
		Note:          r.Note,
		CreatedAt:     r.CreatedAt.Format(time.RFC3339),
		CreatedByName: r.CreatedByName,
		ClinicName:    r.ClinicName,
		IsOwn:         r.IsOwn,
	}
}

// ListToothCharts отдаёт все снимки зубной карты пациента.
func (h *Handlers) ListToothCharts(w http.ResponseWriter, r *http.Request) {
	clinicID, err := h.clinicID(r.Context())
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	patientID, err := idParam(r)
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	if err := h.checkPatientAccess(r.Context(), patientID); err != nil {
		httpx.Fail(w, err)
		return
	}
	rows, err := h.q.ListToothCharts(r.Context(), sqlc.ListToothChartsParams{
		PatientID:      patientID,
		ViewerClinicID: clinicID,
	})
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	out := make([]toothChartDTO, 0, len(rows))
	for _, row := range rows {
		out = append(out, toToothChartDTO(row))
	}
	httpx.JSON(w, http.StatusOK, out)
}

// CreateToothChart сохраняет новый снимок всей карты. Карта общая для
// платформы, поэтому снимок может сделать любая клиника, открывшая пациента.
func (h *Handlers) CreateToothChart(w http.ResponseWriter, r *http.Request) {
	clinicID, err := h.clinicID(r.Context())
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	patientID, err := idParam(r)
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	patient, err := h.q.GetPatient(r.Context(), patientID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			httpx.Fail(w, httpx.NewError(http.StatusNotFound, "пациент не найден"))
			return
		}
		httpx.Fail(w, err)
		return
	}
	var in toothChartInput
	if err := httpx.Decode(r, &in); err != nil {
		httpx.Fail(w, err)
		return
	}
	if err := in.normalize(); err != nil {
		httpx.Fail(w, err)
		return
	}
	teeth, err := json.Marshal(in.Teeth)
	if err != nil {
		httpx.Fail(w, err)
		return
	}

	userID, _ := middleware.UserID(r.Context())
	id, err := h.q.CreateToothChart(r.Context(), sqlc.CreateToothChartParams{
		PatientID: patientID,
		ClinicID:  clinicID,
		Teeth:     teeth,
		Note:      in.Note,
		CreatedBy: pgtype.Int8{Int64: userID, Valid: userID > 0},
	})
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	h.logEvent(r.Context(), clinicID, eventToothUpdate, "Сохранил зубную карту: "+patient.FullName)
	httpx.JSON(w, http.StatusCreated, map[string]int64{"id": id})
}

// DeleteToothChart убирает ошибочный снимок: карта возвращается к предыдущему.
// Удалить можно только снимок своей клиники.
func (h *Handlers) DeleteToothChart(w http.ResponseWriter, r *http.Request) {
	clinicID, err := h.clinicID(r.Context())
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	patientID, err := idParam(r)
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	chartID, err := idParamFromString(chi.URLParam(r, "chartId"))
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	chart, err := h.q.GetToothChart(r.Context(), chartID)
	if err != nil || chart.PatientID != patientID {
		if err == nil || errors.Is(err, pgx.ErrNoRows) {
			httpx.Fail(w, httpx.NewError(http.StatusNotFound, "снимок зубной карты не найден"))
			return
		}
		httpx.Fail(w, err)
		return
	}
	patient, err := h.q.GetPatient(r.Context(), patientID)
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	n, err := h.q.DeleteToothChart(r.Context(), sqlc.DeleteToothChartParams{ID: chartID, ClinicID: clinicID})
	if err != nil {
		httpx.Fail(w, err)
		return
	}
	if n == 0 {
		httpx.Fail(w, httpx.NewError(http.StatusForbidden, "снимок сделала другая клиника - удалить его нельзя"))
		return
	}
	h.logEvent(r.Context(), clinicID, eventToothDelete,
		"Удалил снимок зубной карты от "+chart.CreatedAt.Format("02.01.2006 15:04")+": "+patient.FullName)
	httpx.JSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
