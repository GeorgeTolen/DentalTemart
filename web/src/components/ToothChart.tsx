import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useDeleteToothChart, useSaveToothChart, useToothCharts } from "../api/hooks";
import { errorMessage } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { useT } from "../lib/i18n";
import { age, formatDateTime } from "../lib/datetime";
import type {
  Patient,
  SurfaceCondition,
  ToothChartSnapshot,
  ToothCondition,
  ToothState,
  ToothSurface,
} from "../lib/types";
import { Button, Input, Modal } from "./ui";

/*
 * Зубная карта (одонтограмма). Зубы стоят как во рту: верхняя челюсть сверху,
 * нижняя снизу, правая сторона пациента - слева от врача. Ряд нарисован как
 * анатомическая схема: зубы вплотную, между челюстями - виды сверху с пятью
 * поверхностями для кариеса и пломб, на рисунке зуба - состояния целиком
 * (коронка, имплант, пульпит…).
 *
 * Правки зубов копятся в черновике и сохраняются одним снимком всей карты.
 * Текущая карта - последний снимок; любой прошлый снимок можно открыть и
 * посмотреть в нём конкретный зуб.
 */

// --- Справочники -------------------------------------------------------------

export const CONDITION_LABELS: Record<ToothCondition, string> = {
  pulpitis: "Пульпит",
  periodontitis: "Периодонтит",
  crown: "Коронка",
  post: "Штифт",
  implant: "Имплант",
  missing: "Отсутствует",
  extract: "Удалить",
  observe: "Под наблюдением",
};

export const SURFACE_CONDITION_LABELS: Record<SurfaceCondition, string> = {
  caries: "Кариес",
  filling: "Пломба",
};

const COLORS: Record<ToothCondition | SurfaceCondition, string> = {
  caries: "#111827",
  filling: "#2563eb",
  pulpitis: "#ea580c",
  periodontitis: "#9333ea",
  crown: "#d97706",
  post: "#475569",
  implant: "#64748b",
  missing: "#94a3b8",
  extract: "#e11d48",
  observe: "#0891b2",
};

// Группы в редакторе зуба: так врачу быстрее найти нужное.
const CONDITION_GROUPS: { title: string; items: ToothCondition[] }[] = [
  { title: "Диагноз", items: ["pulpitis", "periodontitis"] },
  { title: "Лечение и ортопедия", items: ["crown", "post", "implant"] },
  { title: "Прочее", items: ["missing", "extract", "observe"] },
];

const LEGEND: (ToothCondition | SurfaceCondition)[] = [
  "caries",
  "filling",
  "pulpitis",
  "periodontitis",
  "crown",
  "post",
  "implant",
  "missing",
  "extract",
  "observe",
];

const SURFACES: ToothSurface[] = ["M", "D", "O", "B", "L"];

// Ряды по FDI в порядке «как видит врач».
const ADULT_ROWS = {
  upper: [[18, 17, 16, 15, 14, 13, 12, 11], [21, 22, 23, 24, 25, 26, 27, 28]],
  lower: [[48, 47, 46, 45, 44, 43, 42, 41], [31, 32, 33, 34, 35, 36, 37, 38]],
};
const BABY_ROWS = {
  upper: [[55, 54, 53, 52, 51], [61, 62, 63, 64, 65]],
  lower: [[85, 84, 83, 82, 81], [71, 72, 73, 74, 75]],
};

// --- Геометрия зуба ----------------------------------------------------------

type ToothKind = "incisor" | "canine" | "premolar" | "molar";

const quadrant = (n: number) => Math.floor(n / 10);
const isBaby = (n: number) => quadrant(n) >= 5;
const isUpper = (n: number) => [1, 2, 5, 6].includes(quadrant(n));
// Правая сторона пациента стоит слева на экране, и медиальная (к центру)
// поверхность у неё смотрит вправо.
const isScreenLeft = (n: number) => [1, 4, 5, 8].includes(quadrant(n));

function toothKind(n: number): ToothKind {
  const i = n % 10;
  if (i <= 2) return "incisor";
  if (i === 3) return "canine";
  if (isBaby(n)) return "molar";
  return i <= 5 ? "premolar" : "molar";
}

const ADULT_NAMES = [
  "",
  "Центральный резец",
  "Боковой резец",
  "Клык",
  "Первый премоляр",
  "Второй премоляр",
  "Первый моляр",
  "Второй моляр",
  "Зуб мудрости",
];
const BABY_NAMES = ["", "Центральный резец", "Боковой резец", "Клык", "Первый моляр", "Второй моляр"];

function toothSide(n: number): string {
  const upper = isUpper(n);
  const right = isScreenLeft(n);
  if (upper) return right ? "верхний правый" : "верхний левый";
  return right ? "нижний правый" : "нижний левый";
}

function surfaceLabel(n: number, s: ToothSurface): string {
  switch (s) {
    case "M":
      return "Медиальная";
    case "D":
      return "Дистальная";
    case "O":
      return toothKind(n) === "incisor" || toothKind(n) === "canine" ? "Режущий край" : "Жевательная";
    case "B":
      return "Вестибулярная";
    case "L":
      return isUpper(n) ? "Нёбная" : "Язычная";
  }
}

// Контуры нарисованы для верхнего зуба (корни вверху, коронка внизу) в рамке
// 40×100; нижние зубы - то же самое, отражённое по вертикали.
const CROWNS: Record<ToothKind, string> = {
  incisor: "M13 58 C11.5 70 9.5 82 10 92 Q20 97 30 92 C30.5 82 28.5 70 27 58 Q20 52.5 13 58 Z",
  canine: "M12.5 58 C10 66 8.5 76 10 84 Q15 92 20 97 Q25 92 30 84 C31.5 76 30 66 27.5 58 Q20 52.5 12.5 58 Z",
  premolar:
    "M11 58 C8 66 6.5 76 7.5 86 Q10 94 14.5 93 Q20 90 25.5 93 Q30 94 32.5 86 C33.5 76 32 66 29 58 Q20 53 11 58 Z",
  molar:
    "M7 58 C4 66 2.5 76 3.5 86 Q5.5 94 10 93.5 Q14 91 17.5 93.5 Q20 95 22.5 93.5 Q26 91 30 93.5 Q34.5 94 36.5 86 C37.5 76 36 66 33 58 Q27 54.5 20 57 Q13 54.5 7 58 Z",
};

interface RootShape {
  paths: string[];
  // Верхушки корней: туда рисуется очаг периодонтита и ведут каналы.
  apexes: [number, number][];
}

function roots(kind: ToothKind, upper: boolean): RootShape {
  switch (kind) {
    case "incisor":
      return { paths: ["M13 59 C13 42 16 20 20 6 C24 20 27 42 27 59 Z"], apexes: [[20, 9]] };
    case "canine":
      return { paths: ["M12.5 59 C12 40 15.5 14 20 2 C24.5 14 28 40 27.5 59 Z"], apexes: [[20, 5]] };
    case "premolar":
      return { paths: ["M12 59 C12.5 42 16 22 20 8 C24 22 27.5 42 28 59 Z"], apexes: [[20, 11]] };
    case "molar":
      return upper
        ? {
            // Нёбный корень - посередине, «за» щёчными.
            paths: [
              "M15 59 C15.5 44 18 26 20 18 C22 26 24.5 44 25 59 Z",
              "M8 59 C7 44 7 28 9 14 C12 26 15 42 17 59 Z",
              "M23 59 C25 42 28 26 31 14 C33 28 33 44 32 59 Z",
            ],
            apexes: [[10, 17], [30, 17]],
          }
        : {
            paths: [
              "M8 59 C7.5 44 8 28 10.5 12 C13.5 26 16 44 18 59 Z",
              "M22 59 C24 44 26.5 26 29.5 12 C32 28 32.5 44 32 59 Z",
            ],
            apexes: [[11.5, 15], [28.5, 15]],
          };
  }
}

// --- Состояние ---------------------------------------------------------------

export type { ToothState };

// Карта целиком: только зубы с отметками, ключ - номер по FDI.
type Teeth = Record<string, ToothState>;
const NO_TEETH: Teeth = {};

const EMPTY_STATE: ToothState = { conditions: [], surfaces: {} };

function isEmptyState(s: ToothState) {
  return s.conditions.length === 0 && Object.keys(s.surfaces).length === 0;
}

function sameState(a: ToothState, b: ToothState) {
  const norm = (s: ToothState) =>
    JSON.stringify([
      [...s.conditions].sort(),
      SURFACES.map((k) => s.surfaces[k] ?? ""),
    ]);
  return norm(a) === norm(b);
}

const stateIn = (teeth: Teeth, n: number): ToothState => teeth[String(n)] ?? EMPTY_STATE;

// Здоровые зубы в карте не храним - как и сервер.
function cleanTeeth(teeth: Teeth): Teeth {
  const out: Teeth = {};
  for (const [k, st] of Object.entries(teeth)) if (!isEmptyState(st)) out[k] = st;
  return out;
}

// Номера зубов, состояние которых отличается между двумя картами.
function changedTeeth(prev: Teeth, next: Teeth): number[] {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  return [...keys]
    .map(Number)
    .filter((n) => !sameState(stateIn(prev, n), stateIn(next, n)))
    .sort((a, b) => a - b);
}

// Включение состояния с учётом несовместимых: отсутствующий зуб нельзя
// лечить, у импланта нет пульпы и своих поверхностей.
function toggleCondition(s: ToothState, c: ToothCondition): ToothState {
  if (s.conditions.includes(c)) {
    return { ...s, conditions: s.conditions.filter((x) => x !== c) };
  }
  if (c === "missing") return { conditions: ["missing"], surfaces: {} };
  let conditions = s.conditions.filter((x) => x !== "missing");
  let surfaces = s.surfaces;
  if (c === "implant") {
    conditions = conditions.filter((x) => x !== "pulpitis" && x !== "post");
    surfaces = {};
  }
  if (c === "pulpitis" || c === "post") conditions = conditions.filter((x) => x !== "implant");
  return { conditions: [...conditions, c], surfaces };
}

// --- Рисунки -----------------------------------------------------------------
// Линейная графика, как на анатомической схеме: белый зуб с тонким тёмным
// контуром и видимой границей коронки и корня. Цветом выделены только отметки.
// Классы tc-* перекрашивают контур и заливку под тёмную тему (index.css).

const INK = "#334155";
const LINE = 0.9;

// Ширина коронки в рамке 40×100 (самое широкое место): по ней зубы ставятся
// в ряд вплотную, как на анатомической схеме.
const CROWN_SPAN: Record<ToothKind, [number, number]> = {
  incisor: [9.5, 30.5],
  canine: [8.5, 31.5],
  premolar: [6.5, 33.5],
  molar: [2.5, 37.5],
};

// Бороздки между буграми на коронке (вид сбоку).
const CUSP_LINES: Partial<Record<ToothKind, string>> = {
  molar: "M14 91.5 Q14.2 88 14.8 85 M26 91.5 Q25.8 88 25.2 85",
  premolar: "M20 90.5 L20 85.5",
};

// Область поверхности на рисунке коронки (вид сбоку, верхний зуб). Отметка
// закрашивает всю область, обрезанную по контуру коронки.
function surfaceRegion(n: number, s: ToothSurface) {
  const [a, b] = CROWN_SPAN[toothKind(n)];
  const half = (b - a) / 2;
  const mesialRight = isScreenLeft(n);
  const side = Math.max(5, half * 0.5);
  switch (s) {
    case "O":
      return { cx: 20, cy: 91, rx: half * 0.8, ry: 6 };
    case "M":
      return { cx: mesialRight ? b - 1 : a + 1, cy: 77, rx: side, ry: 12 };
    case "D":
      return { cx: mesialRight ? a + 1 : b - 1, cy: 77, rx: side, ry: 12 };
    case "B":
      return { cx: 20, cy: 71, rx: half * 0.5, ry: 7 };
    case "L":
      return { cx: 20, cy: 83, rx: half * 0.45, ry: 5 };
  }
}

// Зуб (вид сбоку) в рамке 40×100 - группа для общей картинки ряда.
function ToothFigure({ tooth, state }: { tooth: number; state: ToothState }) {
  const clipId = `tc-crown-${useId().replace(/:/g, "")}`;
  const kind = toothKind(tooth);
  const upper = isUpper(tooth);
  const r = roots(kind, upper);
  const has = (c: ToothCondition) => state.conditions.includes(c);
  const missing = has("missing");
  const implant = has("implant");
  const crown = has("crown");

  return (
    <g>
      <g
        transform={upper ? undefined : "translate(0 100) scale(1 -1)"}
        opacity={missing ? 0.25 : 1}
        strokeDasharray={missing ? "2 1.5" : undefined}
      >
        <defs>
          <clipPath id={clipId}>
            <path d={CROWNS[kind]} />
          </clipPath>
        </defs>

        {/* Корни или винт импланта */}
        {implant ? (
          <g>
            <path d="M14.5 59 L14.5 18 Q14.5 9 20 7 Q25.5 9 25.5 18 L25.5 59 Z" className="tc-metal tc-ink" fill="#e2e8f0" stroke={INK} strokeWidth={LINE} />
            {[16, 22, 28, 34, 40, 46, 52].map((y) => (
              <line key={y} x1="13" x2="27" y1={y} y2={y - 2} className="tc-ink" stroke={INK} strokeWidth="0.7" />
            ))}
            {/* Абатмент - виден, когда коронки ещё нет */}
            {!crown && <rect x="16" y="58" width="8" height="9" rx="1.5" className="tc-metal tc-ink" fill="#e2e8f0" stroke={INK} strokeWidth={LINE} />}
          </g>
        ) : (
          r.paths.map((d, i) => (
            <path key={i} d={d} className="tc-fill tc-ink" fill="#ffffff" stroke={INK} strokeWidth={LINE} strokeLinejoin="round" />
          ))
        )}

        {/* Коронка: у импланта без коронки её нет */}
        {!(implant && !crown) && (
          <>
            <path
              d={CROWNS[kind]}
              className={crown ? "tc-ink" : "tc-fill tc-ink"}
              fill={crown ? "#fcd34d" : "#ffffff"}
              stroke={INK}
              strokeWidth={LINE}
              strokeLinejoin="round"
            />
            {CUSP_LINES[kind] && (
              <path d={CUSP_LINES[kind]} className="tc-ink" fill="none" stroke={INK} strokeWidth="0.6" strokeLinecap="round" />
            )}
          </>
        )}

        {/* Кариес (чёрным) и пломбы - областью на всю поверхность */}
        {!implant && (
          <g clipPath={`url(#${clipId})`}>
            {SURFACES.map((s) => {
              const c = state.surfaces[s];
              if (!c) return null;
              const e = surfaceRegion(tooth, s);
              return (
                <ellipse
                  key={s}
                  {...e}
                  fill={COLORS[c]}
                  className={c === "caries" ? "tc-ink tc-caries" : "tc-ink"}
                  stroke={INK}
                  strokeWidth="0.5"
                />
              );
            })}
          </g>
        )}

        {/* Пульпа и каналы - при пульпите */}
        {!implant && has("pulpitis") && (
          <g stroke={COLORS.pulpitis} fill={COLORS.pulpitis}>
            <ellipse cx="20" cy="66" rx={kind === "molar" ? 7 : 3.5} ry="4.5" opacity="0.85" />
            {r.apexes.map(([x, y], i) => (
              <line key={i} x1="20" y1="64" x2={x} y2={y + 4} strokeWidth="1.6" strokeLinecap="round" />
            ))}
          </g>
        )}

        {/* Штифт в канале */}
        {!implant && has("post") && (
          <line x1="20" y1="70" x2="20" y2={r.apexes[0][1] + 20} stroke={COLORS.post} strokeWidth="3.2" strokeLinecap="round" />
        )}

        {/* Очаг у верхушки корня */}
        {has("periodontitis") &&
          r.apexes.map(([x, y], i) => (
            <circle key={i} cx={x} cy={y} r="5" fill={COLORS.periodontitis} fillOpacity="0.4" stroke={COLORS.periodontitis} strokeWidth="1" />
          ))}
      </g>
      {has("extract") && (
        <g stroke={COLORS.extract} strokeWidth="2.6" strokeLinecap="round">
          <line x1="8" y1="12" x2="32" y2="90" />
          <line x1="32" y1="12" x2="8" y2="90" />
        </g>
      )}
    </g>
  );
}

// Отдельный рисунок зуба - для окна редактирования.
export function ToothImage({ tooth, state, className = "" }: { tooth: number; state: ToothState; className?: string }) {
  return (
    <svg viewBox="0 0 40 100" className={className} aria-hidden>
      <ToothFigure tooth={tooth} state={state} />
    </svg>
  );
}

// Вид зуба сверху (с жевательной стороны) в рамке 30×30, как средние ряды
// анатомической схемы. Контур - для верхнего зуба, вестибулярной стороной
// вверх; нижние отражаются по вертикали.
const OCCLUSAL: Record<ToothKind, string> = {
  molar:
    "M6 3.5 Q15 1.5 24 3.5 Q28.5 4.5 28 10 Q28.5 15 28 20 Q28.5 26 23.5 27 Q15 28.5 6.5 27 Q1.5 26 2 20 Q1.5 15 2 10 Q1.5 4.5 6 3.5 Z",
  premolar: "M15 2.5 Q25 2.5 26 11 Q27 15 26 19 Q25 27.5 15 27.5 Q5 27.5 4 19 Q3 15 4 11 Q5 2.5 15 2.5 Z",
  canine: "M15 3 Q24 5 25.5 13 Q26 20 19 26 Q15 28.5 11 26 Q4 20 4.5 13 Q6 5 15 3 Z",
  incisor: "M4 8 Q15 3 26 8 Q27.5 11 25 15 Q20 24 15 26 Q10 24 5 15 Q2.5 11 4 8 Z",
};

// Бороздки жевательной поверхности.
const FISSURES: Partial<Record<ToothKind, string>> = {
  molar: "M10.5 12.5 Q15 14.5 19.5 12.5 M15 14 L15 18.5 M10.5 18.5 Q12.8 16.8 15 17.8 Q17.2 16.8 19.5 18.5",
  premolar: "M11 15 Q15 13.8 19 15",
};

// Сектора - в экранных координатах (верх, право, низ, лево), обрезанные по
// контуру зуба.
const SECTORS = {
  top: "M15 15 L-10 -10 L40 -10 Z",
  right: "M15 15 L40 -10 L40 40 Z",
  bottom: "M15 15 L40 40 L-10 40 Z",
  left: "M15 15 L-10 40 L-10 -10 Z",
};

// Какая поверхность в каком секторе: вестибулярная смотрит из-за челюсти
// наружу (у верхних - вверх), медиальная - к середине ряда.
function sectorSurfaces(n: number): { top: ToothSurface; right: ToothSurface; bottom: ToothSurface; left: ToothSurface } {
  const upper = isUpper(n);
  const mesialRight = isScreenLeft(n);
  return {
    top: upper ? "B" : "L",
    bottom: upper ? "L" : "B",
    right: mesialRight ? "M" : "D",
    left: mesialRight ? "D" : "M",
  };
}

const CENTER_SCALE = 0.45;

// Вид сверху с пятью поверхностями - группа в рамке 30×30.
function OcclusalFigure({
  tooth,
  state,
  onSurface,
  showLabels = false,
}: {
  tooth: number;
  state: ToothState;
  onSurface?: (s: ToothSurface) => void;
  showLabels?: boolean;
}) {
  const { t } = useT();
  const clipId = `tc-occ-${useId().replace(/:/g, "")}`;
  const kind = toothKind(tooth);
  const outline = OCCLUSAL[kind];
  const flip = isUpper(tooth) ? undefined : "translate(0 30) scale(1 -1)";
  const sec = sectorSurfaces(tooth);
  const disabled = state.conditions.includes("missing") || state.conditions.includes("implant");
  const fill = (s: ToothSurface) => {
    const c = state.surfaces[s];
    return c ? COLORS[c] : "#ffffff";
  };
  const parts: { s: ToothSurface; d: string; lx: number; ly: number }[] = [
    { s: sec.top, d: SECTORS.top, lx: 15, ly: 6.2 },
    { s: sec.right, d: SECTORS.right, lx: 23.8, ly: 15 },
    { s: sec.bottom, d: SECTORS.bottom, lx: 15, ly: 23.8 },
    { s: sec.left, d: SECTORS.left, lx: 6.2, ly: 15 },
  ];
  const interactive = !!onSurface && !disabled;
  const hover = interactive ? "cursor-pointer hover:opacity-75" : "";
  // Пустая поверхность красится цветом зуба (в тёмной теме - тёмным).
  const surfaceClass = (s: ToothSurface) => {
    const c = state.surfaces[s];
    return `${hover} tc-divider ${!c ? "tc-fill" : c === "caries" ? "tc-caries" : ""}`;
  };
  const shortLabel: Record<ToothSurface, string> = { M: "М", D: "Д", O: "О", B: "В", L: "Я" };
  if (isUpper(tooth)) shortLabel.L = "Н";

  return (
    <g opacity={disabled ? 0.35 : 1}>
      <defs>
        <clipPath id={clipId}>
          <path d={outline} transform={flip} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        {parts.map((p) => (
          <path
            key={p.s}
            d={p.d}
            fill={fill(p.s)}
            stroke="#94a3b8"
            strokeWidth="0.8"
            vectorEffect="non-scaling-stroke"
            className={surfaceClass(p.s)}
            onClick={interactive ? () => onSurface!(p.s) : undefined}
          >
            {interactive && <title>{t(surfaceLabel(tooth, p.s))}</title>}
          </path>
        ))}
      </g>
      <g transform={flip}>
        <path
          d={outline}
          transform={`translate(15 15) scale(${CENTER_SCALE}) translate(-15 -15)`}
          fill={fill("O")}
          stroke="#94a3b8"
          strokeWidth="0.8"
          vectorEffect="non-scaling-stroke"
          className={surfaceClass("O")}
          onClick={interactive ? () => onSurface!("O") : undefined}
        >
          {interactive && <title>{t(surfaceLabel(tooth, "O"))}</title>}
        </path>
        {FISSURES[kind] && !showLabels && !state.surfaces.O && (
          <path d={FISSURES[kind]} className="tc-ink" fill="none" stroke={INK} strokeWidth="0.8" vectorEffect="non-scaling-stroke" strokeLinecap="round" opacity="0.7" pointerEvents="none" />
        )}
        <path d={outline} className="tc-ink" fill="none" stroke={INK} strokeWidth="1.1" vectorEffect="non-scaling-stroke" strokeLinejoin="round" pointerEvents="none" />
      </g>
      {showLabels &&
        [...parts, { s: "O" as ToothSurface, lx: 15, ly: 15 }].map((p) => (
          <text
            key={`l-${p.s}`}
            x={p.lx}
            y={p.ly}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize="3.4"
            fontWeight="600"
            fill={state.surfaces[p.s] ? "#ffffff" : "#64748b"}
            pointerEvents="none"
          >
            {t(shortLabel[p.s])}
          </text>
        ))}
    </g>
  );
}

// Отдельная схема поверхностей - для окна редактирования.
export function SurfaceDiagram({
  className = "",
  ...props
}: {
  tooth: number;
  state: ToothState;
  onSurface?: (s: ToothSurface) => void;
  showLabels?: boolean;
  className?: string;
}) {
  return (
    <svg viewBox="0 0 30 30" className={className}>
      <OcclusalFigure {...props} />
    </svg>
  );
}

// --- Ряд зубов как на анатомической схеме ------------------------------------
// Вся челюсть - одна картинка: зубы стоят вплотную, каждый своей ширины;
// между челюстями - два ряда видов сверху, снаружи - номера.

const NUM_H = 12;
const TOOTH_H = 100;
const OCC_H = 36;
const GAP = 4;
const MID = 6;
// Вертикальные отметки раскладки.
const Y = {
  upperNum: 0,
  upperTooth: NUM_H,
  upperOcc: NUM_H + TOOTH_H + GAP,
  divider: NUM_H + TOOTH_H + GAP + OCC_H + GAP,
  lowerOcc: NUM_H + TOOTH_H + GAP + OCC_H + GAP * 2,
  lowerTooth: NUM_H + TOOTH_H + GAP + OCC_H * 2 + GAP * 3,
};
const ARCH_H = Y.lowerTooth + TOOTH_H + NUM_H;

const slotWidth = (n: number) => {
  const [a, b] = CROWN_SPAN[toothKind(n)];
  return b - a;
};

function DentalArch({
  rows,
  teeth,
  highlight,
  onOpen,
  describe,
}: {
  rows: { upper: number[][]; lower: number[][] };
  teeth: Teeth;
  highlight: number[];
  onOpen: (n: number) => void;
  describe: (n: number, s: ToothState) => string;
}) {
  const { t } = useT();
  const leftW = rows.upper[0].reduce((s, n) => s + slotWidth(n), 0);
  const rightW = rows.upper[1].reduce((s, n) => s + slotWidth(n), 0);
  const width = leftW + MID + rightW;

  const renderRow = (row: number[], startX: number, upper: boolean) => {
    let x = startX;
    return row.map((n) => {
      const w = slotWidth(n);
      const x0 = x;
      x += w;
      const state = stateIn(teeth, n);
      const marked = !isEmptyState(state);
      const observed = state.conditions.includes("observe");
      const [a] = CROWN_SPAN[toothKind(n)];
      const occScale = (w / 30) * 0.92;
      const occSize = 30 * occScale;
      const numY = upper ? Y.upperNum + NUM_H / 2 : Y.lowerTooth + TOOTH_H + NUM_H / 2;
      const top = upper ? Y.upperNum : Y.lowerOcc - GAP / 2;
      const bottom = upper ? Y.upperOcc + OCC_H + GAP / 2 : ARCH_H;
      return (
        <g
          key={n}
          className="tc-tooth cursor-pointer outline-none"
          role="button"
          tabIndex={0}
          aria-label={`${n} · ${toothTitle(t, n)}`}
          onClick={() => onOpen(n)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpen(n);
            }
          }}
        >
          <title>{`${n} · ${toothTitle(t, n)}\n${describe(n, state)}`}</title>
          <rect className={highlight.includes(n) ? "tc-hit tc-changed" : "tc-hit"} x={x0 + 0.5} y={top} width={w - 1} height={bottom - top} rx="4" />
          <g transform={`translate(${x0 - a} ${upper ? Y.upperTooth : Y.lowerTooth})`}>
            <ToothFigure tooth={n} state={state} />
          </g>
          <g
            transform={`translate(${x0 + (w - occSize) / 2} ${(upper ? Y.upperOcc : Y.lowerOcc) + (OCC_H - occSize) / 2}) scale(${occScale})`}
          >
            <OcclusalFigure tooth={n} state={state} />
          </g>
          {observed && (
            <rect x={x0 + w / 2 - 7} y={numY - 4.5} width="14" height="9" rx="4.5" fill="#cffafe" stroke="#22d3ee" strokeWidth="0.6" />
          )}
          <text
            x={x0 + w / 2}
            y={numY}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize="6.5"
            fontWeight="600"
            className={observed ? "tc-num-observe" : marked ? "tc-num-on" : "tc-num"}
          >
            {n}
          </text>
        </g>
      );
    });
  };

  const midX = leftW + MID / 2;
  return (
    <svg
      viewBox={`0 0 ${width} ${ARCH_H}`}
      className="mx-auto block w-full"
      style={{ maxWidth: width * 1.45, minWidth: width * 1.3 }}
    >
      <line x1={midX} x2={midX} y1={Y.upperTooth} y2={Y.lowerTooth + TOOTH_H} className="tc-divider" stroke="#cbd5e1" strokeWidth="0.6" strokeDasharray="2 2" />
      <line x1="0" x2={width} y1={Y.divider} y2={Y.divider} className="tc-divider" stroke="#cbd5e1" strokeWidth="0.6" strokeDasharray="2 2" />
      {renderRow(rows.upper[0], 0, true)}
      {renderRow(rows.upper[1], leftW + MID, true)}
      {renderRow(rows.lower[0], 0, false)}
      {renderRow(rows.lower[1], leftW + MID, false)}
    </svg>
  );
}

// Короткое описание состояния: «Кариес: М, О · Коронка».
function useDescribe() {
  const { t } = useT();
  return (tooth: number, s: ToothState): string => {
    if (isEmptyState(s)) return t("Здоров");
    const parts: string[] = [];
    for (const c of ["caries", "filling"] as SurfaceCondition[]) {
      const list = SURFACES.filter((k) => s.surfaces[k] === c).map((k) => t(surfaceLabel(tooth, k)).toLowerCase());
      if (list.length) parts.push(`${t(SURFACE_CONDITION_LABELS[c])}: ${list.join(", ")}`);
    }
    for (const c of s.conditions) parts.push(t(CONDITION_LABELS[c]));
    return parts.join(" · ");
  };
}

function toothTitle(t: (s: string) => string, n: number) {
  const names = isBaby(n) ? BABY_NAMES : ADULT_NAMES;
  const baby = isBaby(n) ? ` (${t("молочный")})` : "";
  return `${t(names[n % 10])}, ${t(toothSide(n))}${baby}`;
}

// --- Окно зубной карты -------------------------------------------------------

// Карта открывается по кнопке из карточки пациента - в окне, а не на всю
// страницу. Несохранённые правки при закрытии переспрашиваются.
export function ToothChartModal({ patient, onClose }: { patient: Patient; onClose: () => void }) {
  const { t } = useT();
  const [dirty, setDirty] = useState(false);
  const onDirtyChange = useCallback((d: boolean) => setDirty(d), []);

  function close() {
    if (dirty && !confirm(t("Закрыть зубную карту? Несохранённые изменения пропадут."))) return;
    onClose();
  }

  return (
    <Modal size="xl" title={`${t("Зубная карта")} · ${patient.full_name}`} onClose={close}>
      <ToothChartSection patient={patient} onDirtyChange={onDirtyChange} />
    </Modal>
  );
}

// --- Раздел карточки пациента ------------------------------------------------

const HISTORY_PREVIEW = 5;

function ToothChartSection({
  patient,
  onDirtyChange,
}: {
  patient: Patient;
  // Есть ли несохранённые правки - чтобы окно переспросило перед закрытием.
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t } = useT();
  const { readOnly } = useAuth();
  const describe = useDescribe();
  const { data: snapshots = [], isLoading } = useToothCharts(patient.id);
  const save = useSaveToothChart();
  const del = useDeleteToothChart();
  const [dentition, setDentition] = useState<"adult" | "baby" | null>(null);
  // Открытый прошлый снимок; null - текущая карта.
  const [viewingId, setViewingId] = useState<number | null>(null);
  // Несохранённые правки текущей карты; null - правок нет.
  const [draft, setDraft] = useState<Teeth | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [openTooth, setOpenTooth] = useState<number | null>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);

  const latest = snapshots.length ? snapshots[snapshots.length - 1].teeth : NO_TEETH;
  const viewingIndex = viewingId === null ? -1 : snapshots.findIndex((s) => s.id === viewingId);
  const viewing = viewingIndex >= 0 ? snapshots[viewingIndex] : null;
  const shown = viewing ? viewing.teeth : (draft ?? latest);
  const editable = !readOnly && !viewing;
  const dirtyTeeth = draft ? changedTeeth(latest, draft) : [];
  // На карте подсвечены зубы, которые сейчас правят или которые менялись в
  // открытом снимке.
  const highlight = viewing
    ? changedTeeth(viewingIndex > 0 ? snapshots[viewingIndex - 1].teeth : NO_TEETH, viewing.teeth)
    : dirtyTeeth;

  useEffect(() => onDirtyChange(draft !== null), [draft, onDirtyChange]);

  // Несохранённую карту легко потерять, закрыв вкладку, - браузер переспросит.
  useEffect(() => {
    if (!draft) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [draft]);

  // Молочные зубы по умолчанию - малышам и тем, у кого отмечены только они.
  const autoDentition = useMemo(() => {
    const keys = Object.keys(latest).map(Number);
    const hasBaby = keys.some(isBaby);
    const hasAdult = keys.some((n) => !isBaby(n));
    if (hasBaby && !hasAdult) return "baby";
    if (hasAdult) return "adult";
    const years = age(patient.birth_date);
    return years !== null && years < 6 ? "baby" : "adult";
  }, [latest, patient.birth_date]);
  const mode = dentition ?? autoDentition;
  const rows = mode === "baby" ? BABY_ROWS : ADULT_ROWS;

  // Сколько зубов с каждым состоянием - видно в легенде.
  const counts = useMemo(() => {
    const out: Partial<Record<ToothCondition | SurfaceCondition, number>> = {};
    for (const [key, st] of Object.entries(shown)) {
      if (isBaby(Number(key)) !== (mode === "baby")) continue;
      const seen = new Set<string>([...st.conditions, ...Object.values(st.surfaces)]);
      for (const c of seen) out[c as ToothCondition] = (out[c as ToothCondition] ?? 0) + 1;
    }
    return out;
  }, [shown, mode]);

  const history = useMemo(
    () =>
      snapshots
        .map((s, i) => ({ snap: s, changed: changedTeeth(i > 0 ? snapshots[i - 1].teeth : NO_TEETH, s.teeth) }))
        .reverse(),
    [snapshots]
  );
  const visibleHistory = showAllHistory ? history : history.slice(0, HISTORY_PREVIEW);

  function applyTooth(n: number, state: ToothState) {
    const next = cleanTeeth({ ...(draft ?? latest), [String(n)]: state });
    setDraft(changedTeeth(latest, next).length ? next : null);
  }

  function discard() {
    if (!confirm(t("Отменить несохранённые изменения зубной карты?"))) return;
    setDraft(null);
    setNote("");
    setError("");
  }

  async function submit() {
    if (!draft) return;
    setError("");
    try {
      await save.mutateAsync({ patientId: patient.id, teeth: draft, note: note.trim() });
      setDraft(null);
      setNote("");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function removeSnapshot(id: number) {
    if (!confirm(t("Удалить снимок? Карта вернётся к предыдущему снимку."))) return;
    try {
      await del.mutateAsync({ patientId: patient.id, chartId: id });
      if (viewingId === id) setViewingId(null);
    } catch (e) {
      alert(errorMessage(e));
    }
  }

  return (
    <div>
      <div className="mb-3 flex justify-end">
        <div className="flex gap-1 rounded-2xl bg-slate-100 p-1">
          {(
            [
              { key: "adult", label: "Постоянные" },
              { key: "baby", label: "Молочные" },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              onClick={() => setDentition(item.key)}
              className={`rounded-xl px-3 py-1.5 text-sm font-medium transition ${
                mode === item.key ? "bg-white text-ink shadow-sm" : "text-slate-500 hover:text-ink"
              }`}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-2xl border border-slate-100 p-4">
        {viewing && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-700">
            <span>
              {t("Снимок от {date}", { date: formatDateTime(viewing.created_at) })}
              {viewing.created_by_name && ` · ${viewing.created_by_name}`}
              {!viewing.is_own && viewing.clinic_name && ` · ${viewing.clinic_name}`}
            </span>
            <Button variant="secondary" onClick={() => setViewingId(null)}>
              {t("Вернуться к текущей карте")}
            </Button>
          </div>
        )}
        {isLoading ? (
          <div className="p-10 text-center text-slate-400">{t("Загрузка…")}</div>
        ) : (
          <div className="overflow-x-auto">
            <div className="mx-auto w-fit min-w-full">
              <div className="mb-1 flex justify-between px-1 text-[11px] uppercase tracking-wide text-slate-400">
                <span>{t("Правая сторона")}</span>
                <span>{t("Верхняя челюсть")}</span>
                <span>{t("Левая сторона")}</span>
              </div>
              <DentalArch rows={rows} teeth={shown} highlight={highlight} onOpen={setOpenTooth} describe={describe} />
              <div className="mt-1 text-center text-[11px] uppercase tracking-wide text-slate-400">
                {t("Нижняя челюсть")}
              </div>
            </div>
          </div>
        )}

        {/* Несохранённые правки: снимок всей карты пишется одной кнопкой */}
        {draft && !viewing && (
          <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
            <div className="text-sm text-amber-800">
              {t("Не сохранено: изменены зубы {list}", { list: dirtyTeeth.join(", ") })}
            </div>
            <div className="mt-2 flex flex-wrap items-start gap-2">
              <div className="min-w-[220px] flex-1">
                <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("Комментарий к снимку (необязательно)")} />
              </div>
              <Button onClick={submit} disabled={save.isPending}>
                {save.isPending ? t("Сохранение…") : t("Сохранить снимок")}
              </Button>
              <Button variant="secondary" onClick={discard} disabled={save.isPending}>
                {t("Отменить изменения")}
              </Button>
            </div>
            {error && <div className="mt-2 text-sm text-red-600">{t(error)}</div>}
          </div>
        )}

        {/* Легенда со счётчиками */}
        <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1.5 border-t border-slate-100 pt-3 text-xs text-slate-500">
          {LEGEND.map((c) => (
            <span key={c} className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full ring-1 ring-slate-300" style={{ backgroundColor: COLORS[c] }} />
              {t(c === "caries" || c === "filling" ? SURFACE_CONDITION_LABELS[c] : CONDITION_LABELS[c])}
              {counts[c] ? <span className="font-semibold text-ink">{counts[c]}</span> : null}
            </span>
          ))}
        </div>
        {editable && !draft && (
          <div className="mt-2 text-xs text-slate-400">
            {t("Нажмите на зуб, чтобы отметить его состояние, затем сохраните снимок карты")}
          </div>
        )}
      </div>

      {/* История снимков */}
      {history.length > 0 && (
        <div className="mt-3 rounded-2xl border border-slate-100 p-4">
          <div className="mb-2 text-sm font-semibold text-slate-500">{t("История снимков")}</div>
          <div className="divide-y divide-slate-100">
            {visibleHistory.map(({ snap, changed }) => {
              const isCurrent = snap.id === snapshots[snapshots.length - 1]?.id;
              const active = viewing ? viewing.id === snap.id : isCurrent;
              return (
                <div
                  key={snap.id}
                  className={`flex flex-wrap items-start gap-3 py-2 text-sm ${active ? "bg-brand-bg/60 -mx-2 rounded-xl px-2" : ""}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-ink">
                      {formatDateTime(snap.created_at)}
                      {isCurrent && (
                        <span className="ml-2 rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700">{t("Текущая")}</span>
                      )}
                    </div>
                    <div className="text-slate-500">
                      {changed.length
                        ? t("Изменены зубы: {list}", { list: changed.join(", ") })
                        : t("Без изменений")}
                    </div>
                    {snap.note && <div className="whitespace-pre-wrap text-slate-600">{snap.note}</div>}
                    <div className="text-xs text-slate-400">
                      {snap.created_by_name}
                      {!snap.is_own && snap.clinic_name && ` · ${snap.clinic_name}`}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    {!active && (
                      <button
                        className="text-sm text-brand hover:underline"
                        onClick={() => setViewingId(isCurrent ? null : snap.id)}
                      >
                        {t("Открыть")}
                      </button>
                    )}
                    {!readOnly && snap.is_own && (
                      <button className="text-sm text-red-500 hover:underline" onClick={() => removeSnapshot(snap.id)}>
                        {t("Удалить")}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {history.length > HISTORY_PREVIEW && (
            <Button variant="secondary" className="mt-2" onClick={() => setShowAllHistory((v) => !v)}>
              {showAllHistory ? t("Свернуть") : t("Показать всю историю (ещё {n})", { n: history.length - HISTORY_PREVIEW })}
            </Button>
          )}
        </div>
      )}

      {openTooth !== null && (
        <ToothEditor
          tooth={openTooth}
          state={stateIn(shown, openTooth)}
          snapshots={snapshots}
          upTo={viewing ? viewingIndex : snapshots.length - 1}
          editable={editable}
          onApply={(s) => applyTooth(openTooth, s)}
          onClose={() => setOpenTooth(null)}
        />
      )}
    </div>
  );
}

// --- Редактор одного зуба ----------------------------------------------------

function ToothEditor({
  tooth,
  state,
  snapshots,
  upTo,
  editable,
  onApply,
  onClose,
}: {
  tooth: number;
  state: ToothState;
  snapshots: ToothChartSnapshot[];
  // Индекс открытого снимка: история зуба показывается до него включительно.
  upTo: number;
  editable: boolean;
  onApply: (s: ToothState) => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const describe = useDescribe();
  const [draft, setDraft] = useState<ToothState>(state);
  const [tool, setTool] = useState<SurfaceCondition | "clear">("caries");

  const surfacesLocked = draft.conditions.includes("missing") || draft.conditions.includes("implant");
  const changed = !sameState(draft, state);

  // История зуба - снимки, в которых его состояние менялось.
  const history = useMemo(() => {
    const out: { snap: ToothChartSnapshot; state: ToothState }[] = [];
    let prev = EMPTY_STATE;
    snapshots.slice(0, upTo + 1).forEach((snap) => {
      const cur = stateIn(snap.teeth, tooth);
      if (!sameState(prev, cur)) out.push({ snap, state: cur });
      prev = cur;
    });
    return out.reverse();
  }, [snapshots, upTo, tooth]);

  function applySurface(s: ToothSurface) {
    if (!editable || surfacesLocked) return;
    setDraft((d) => {
      const surfaces = { ...d.surfaces };
      // Повторный клик тем же инструментом снимает отметку.
      if (tool === "clear" || surfaces[s] === tool) delete surfaces[s];
      else surfaces[s] = tool;
      return { ...d, surfaces };
    });
  }

  return (
    <Modal
      size="lg"
      title={`${t("Зуб")} ${tooth} · ${toothTitle(t, tooth)}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {editable ? t("Отмена") : t("Закрыть")}
          </Button>
          {editable && (
            <Button
              onClick={() => {
                onApply(draft);
                onClose();
              }}
              disabled={!changed}
            >
              {t("Применить")}
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-6 md:grid-cols-[220px_1fr]">
        {/* Рисунок и поверхности */}
        <div className="flex flex-col items-center">
          <ToothImage tooth={tooth} state={draft} className="h-52 w-[84px]" />
          <SurfaceDiagram
            tooth={tooth}
            state={draft}
            onSurface={editable ? applySurface : undefined}
            showLabels
            className="mt-3 h-32 w-32"
          />
          {editable && (
            <>
              <div className="mt-3 flex gap-1 rounded-xl bg-slate-100 p-1">
                {(["caries", "filling", "clear"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    disabled={surfacesLocked}
                    onClick={() => setTool(k)}
                    className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition disabled:opacity-40 ${
                      tool === k ? "bg-white text-ink shadow-sm" : "text-slate-500 hover:text-ink"
                    }`}
                  >
                    {k !== "clear" && (
                      <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: COLORS[k] }} />
                    )}
                    {k === "clear" ? t("Стереть") : t(SURFACE_CONDITION_LABELS[k])}
                  </button>
                ))}
              </div>
              <p className="mt-2 text-center text-xs text-slate-400">
                {surfacesLocked
                  ? t("У отсутствующего зуба и импланта поверхности не отмечаются")
                  : t("Выберите отметку и нажмите на поверхность на схеме")}
              </p>
            </>
          )}
        </div>

        {/* Состояния зуба целиком */}
        <div className="space-y-4">
          <div className="rounded-xl bg-slate-50 px-3 py-2 text-sm">
            <span className="text-slate-400">{changed ? t("После изменения") : t("Состояние")}: </span>
            <span className="text-ink">{describe(tooth, draft)}</span>
          </div>

          {CONDITION_GROUPS.map((g) => (
            <div key={g.title}>
              <div className="mb-1.5 text-xs font-medium uppercase tracking-wide text-slate-400">{t(g.title)}</div>
              <div className="flex flex-wrap gap-2">
                {g.items.map((c) => {
                  const on = draft.conditions.includes(c);
                  return (
                    <button
                      key={c}
                      type="button"
                      disabled={!editable}
                      onClick={() => setDraft((d) => toggleCondition(d, c))}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm transition disabled:cursor-default ${
                        on ? "text-white" : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                      }`}
                      style={on ? { backgroundColor: COLORS[c], borderColor: COLORS[c] } : undefined}
                    >
                      {!on && <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: COLORS[c] }} />}
                      {t(CONDITION_LABELS[c])}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          {editable && (
            <>
              <Button variant="secondary" onClick={() => setDraft(EMPTY_STATE)} disabled={isEmptyState(draft)}>
                {t("Здоров - снять все отметки")}
              </Button>
              <p className="text-xs text-slate-400">
                {t("Изменения попадут в историю после кнопки «Сохранить снимок» под картой")}
              </p>
            </>
          )}
        </div>
      </div>

      {/* История зуба по снимкам */}
      <div className="mt-6 border-t border-slate-100 pt-4">
        <div className="mb-2 text-sm font-semibold text-slate-500">{t("История зуба")}</div>
        {history.length === 0 ? (
          <div className="text-sm text-slate-400">{t("Отметок пока нет")}</div>
        ) : (
          <div className="space-y-2">
            {history.map(({ snap, state: s }) => (
              <div key={snap.id} className="rounded-xl bg-slate-50 px-3 py-2 text-sm">
                <div className="text-ink">{describe(tooth, s)}</div>
                {snap.note && <div className="whitespace-pre-wrap text-slate-500">{snap.note}</div>}
                <div className="text-xs text-slate-400">
                  {formatDateTime(snap.created_at)}
                  {snap.created_by_name && ` · ${snap.created_by_name}`}
                  {!snap.is_own && snap.clinic_name && ` · ${snap.clinic_name}`}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
