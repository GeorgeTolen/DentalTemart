-- Зубная карта пациента (одонтограмма).
--
-- Каждая строка — снимок всей карты на момент сохранения: какие состояния у
-- каждого зуба целиком (коронка, пульпит, отсутствует…) и что на каждой из
-- пяти поверхностей (кариес, пломба). Текущая карта — последний снимок, а
-- цепочка снимков и есть история: врач открывает любой прошлый снимок и
-- смотрит, каким был конкретный зуб. Ошибочный снимок удаляют — карта
-- возвращается к предыдущему.
--
-- Карта, как и вся медкарта, общая для платформы: снимки разных клиник ложатся
-- в одну историю, удалять можно только свои (clinic_id).
CREATE TABLE tooth_charts (
    id         BIGSERIAL PRIMARY KEY,
    patient_id BIGINT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    clinic_id  BIGINT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
    -- Только зубы с отметками, ключ — номер по FDI (11–48, молочные 51–85):
    -- {"16": {"conditions": ["pulpitis"], "surfaces": {"O": "caries"}}}.
    -- Состояния зуба целиком: pulpitis | periodontitis | crown | post |
    -- implant | missing | extract | observe; поверхности M, D, O, B, L —
    -- caries | filling. Зуба нет в снимке — он здоров.
    teeth      JSONB NOT NULL DEFAULT '{}',
    note       TEXT NOT NULL DEFAULT '',
    created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_tooth_charts_patient ON tooth_charts (patient_id, created_at);
