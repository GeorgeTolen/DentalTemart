-- name: ListToothCharts :many
-- Все снимки зубной карты пациента, от старых к новым: последний — текущая
-- карта, по разнице соседних клиент показывает, какие зубы менялись.
SELECT tc.id, tc.patient_id, tc.clinic_id, tc.teeth, tc.note, tc.created_at,
       COALESCE(u.full_name, '') AS created_by_name,
       COALESCE(c.name, '') AS clinic_name,
       (tc.clinic_id = sqlc.arg('viewer_clinic_id')) AS is_own
FROM tooth_charts tc
LEFT JOIN users u ON u.id = tc.created_by
LEFT JOIN clinics c ON c.id = tc.clinic_id
WHERE tc.patient_id = sqlc.arg('patient_id')
ORDER BY tc.created_at, tc.id;

-- name: CreateToothChart :one
INSERT INTO tooth_charts (patient_id, clinic_id, teeth, note, created_by)
VALUES ($1, $2, $3, $4, $5)
RETURNING id;

-- name: GetToothChart :one
SELECT * FROM tooth_charts WHERE id = $1;

-- name: DeleteToothChart :execrows
DELETE FROM tooth_charts WHERE id = $1 AND clinic_id = $2;
