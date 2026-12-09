package handlers

import (
	"slices"
	"testing"
)

func TestValidTooth(t *testing.T) {
	for _, n := range []int{11, 18, 21, 28, 31, 38, 41, 48, 51, 55, 61, 65, 71, 75, 81, 85} {
		if !validTooth(n) {
			t.Errorf("validTooth(%d) = false, want true", n)
		}
	}
	for _, n := range []int{0, 10, 19, 29, 50, 56, 66, 76, 86, 91, 100} {
		if validTooth(n) {
			t.Errorf("validTooth(%d) = true, want false", n)
		}
	}
}

func TestToothChartNormalize(t *testing.T) {
	in := toothChartInput{
		Teeth: map[string]toothState{
			"16": {Conditions: []string{"observe", "pulpitis", "pulpitis"}, Surfaces: map[string]string{"O": "caries", "M": ""}},
			// Здоровый зуб в снимке не хранится.
			"21": {Conditions: []string{}, Surfaces: map[string]string{"M": ""}},
		},
		Note: "  осмотр ",
	}
	if err := in.normalize(); err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if _, ok := in.Teeth["21"]; ok || len(in.Teeth) != 1 {
		t.Errorf("teeth = %v, want only 16", in.Teeth)
	}
	st := in.Teeth["16"]
	if !slices.Equal(st.Conditions, []string{"pulpitis", "observe"}) {
		t.Errorf("conditions = %v, want canonical order without duplicates", st.Conditions)
	}
	if len(st.Surfaces) != 1 || st.Surfaces["O"] != "caries" {
		t.Errorf("surfaces = %v, want only O=caries", st.Surfaces)
	}
	if in.Note != "осмотр" {
		t.Errorf("note = %q, want trimmed", in.Note)
	}

	bad := []map[string]toothState{
		{"19": {Conditions: []string{"crown"}}},
		{"abc": {Conditions: []string{"crown"}}},
		{"16": {Conditions: []string{"broken"}}},
		{"16": {Surfaces: map[string]string{"X": "caries"}}},
		{"16": {Surfaces: map[string]string{"O": "crown"}}},
		{"16": {Conditions: []string{"missing", "crown"}}},
		{"16": {Conditions: []string{"missing"}, Surfaces: map[string]string{"O": "caries"}}},
	}
	for i, teeth := range bad {
		b := toothChartInput{Teeth: teeth}
		if err := b.normalize(); err == nil {
			t.Errorf("case %d: normalize(%v) = nil, want error", i, teeth)
		}
	}
}
