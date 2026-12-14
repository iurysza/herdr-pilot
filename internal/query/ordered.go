package query

import (
	"bytes"
	"encoding/json"
)

// OrderedMap is a string-keyed map that marshals in insertion order, like a
// JS object with non-integer keys.
type OrderedMap[V any] struct {
	keys []string
	vals map[string]V
}

// Set inserts or replaces a value.
func (m *OrderedMap[V]) Set(k string, v V) {
	if m.vals == nil {
		m.vals = map[string]V{}
	}
	if _, ok := m.vals[k]; !ok {
		m.keys = append(m.keys, k)
	}
	m.vals[k] = v
}

// Get returns a value.
func (m *OrderedMap[V]) Get(k string) (V, bool) {
	v, ok := m.vals[k]
	return v, ok
}

// Len returns the number of keys.
func (m *OrderedMap[V]) Len() int { return len(m.keys) }

// MarshalJSON emits keys in insertion order.
func (m OrderedMap[V]) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range m.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		kb, _ := MarshalJS(k)
		b.Write(kb)
		b.WriteByte(':')
		vb, err := MarshalJS(m.vals[k])
		if err != nil {
			return nil, err
		}
		b.Write(vb)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// MarshalJS encodes like JSON.stringify: no HTML escaping, no trailing newline.
func MarshalJS(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}
