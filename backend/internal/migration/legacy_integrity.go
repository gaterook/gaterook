package migration

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/tink-crypto/tink-go/v2/aead"
	"github.com/tink-crypto/tink-go/v2/aead/aesgcm"
	"github.com/tink-crypto/tink-go/v2/aead/subtle"
	"github.com/tink-crypto/tink-go/v2/insecurecleartextkeyset"
	"github.com/tink-crypto/tink-go/v2/keyset"
)

const masterAD = "mcp-gateway/master.keyset/v1"

func legacyKeyID(handle *keyset.Handle) int64 {
	if handle == nil || handle.Len() == 0 || handle.Len() > 64 {
		return 0
	}
	primary, err := handle.Primary()
	if err != nil || primary.KeyStatus() != keyset.Enabled {
		return 0
	}
	for n := range handle.Len() {
		e, err := handle.Entry(n)
		if err != nil || (e.KeyStatus() != keyset.Enabled && e.KeyStatus() != keyset.Disabled) {
			return 0
		}
		p, ok := e.Key().Parameters().(*aesgcm.Parameters)
		if !ok || p.Variant() != aesgcm.VariantTink || p.KeySizeInBytes() != 32 || p.IVSizeInBytes() != 12 || p.TagSizeInBytes() != 16 {
			return 0
		}
	}
	return int64(primary.KeyID())
}

// Match KeysetFile, MasterKeyService and Envelope using Tink's native formats.
// The existing OS protection bit is mandatory. Never retry as cleartext.
func (r *legacyReader) unlock(master, key []byte) error {
	var handle *keyset.Handle
	var err error
	if !jsontext.Value(master).IsValid() {
		return errLocked
	}
	reader := keyset.NewJSONReader(bytes.NewReader(master))
	switch len(key) {
	case 0:
		handle, err = insecurecleartextkeyset.Read(reader)
	case 32:
		file, errKey := subtle.NewAESGCM(key)
		if errKey != nil {
			return errLocked
		}
		handle, err = keyset.ReadWithAssociatedData(reader, file, []byte(masterAD))
	default:
		return errLocked
	}
	if err != nil {
		return errLocked
	}
	r.keyID = legacyKeyID(handle)
	if r.keyID == 0 {
		return errLocked
	}
	r.master, err = aead.New(handle)
	if err != nil {
		return errLocked
	}
	var sealed struct {
		Version    int64  `json:"v"`
		KeyID      int64  `json:"keyId"`
		DEK        []byte `json:"dek"`
		Ciphertext []byte `json:"ct"`
	}
	var value []byte
	if r.tx.QueryRowContext(r.ctx, "SELECT value FROM setting WHERE key='secrets.mac-root' AND length(CAST(value AS BLOB))<=16384").Scan(&value) != nil ||
		jsonv2.Unmarshal(value, &sealed, jsonv2.RejectUnknownMembers(true)) != nil || sealed.Version != 1 || sealed.KeyID != r.keyID {
		return errIntegrity
	}
	root, err := r.open("mac-root", 1, sealed.Ciphertext, sealed.DEK)
	if err != nil {
		return errLocked
	}
	return r.purposeKeys(root)
}

func (r *legacyReader) open(id string, version int64, ciphertext, wrapped []byte) ([]byte, error) {
	if len(ciphertext) > 4<<20 || len(wrapped) > 16<<10 || version < 1 || version > 2147483647 {
		return nil, errIntegrity
	}
	encrypted, err := keyset.NewBinaryReader(bytes.NewReader(wrapped)).ReadEncrypted()
	if err != nil || len(encrypted.EncryptedKeyset) < 5 || encrypted.EncryptedKeyset[0] != 1 || int64(binary.BigEndian.Uint32(encrypted.EncryptedKeyset[1:5])) != r.keyID {
		return nil, errIntegrity
	}
	tag := "/v1\x00" + id + "\x00" + strconv.FormatInt(version, 10)
	dek, err := keyset.ReadWithAssociatedData(keyset.NewBinaryReader(bytes.NewReader(wrapped)), r.master, []byte("mcp-gateway/dek"+tag))
	if err != nil || legacyKeyID(dek) == 0 || dek.Len() != 1 {
		return nil, errIntegrity
	}
	cipher, err := aead.New(dek)
	if err != nil {
		return nil, errIntegrity
	}
	value, err := cipher.Decrypt(ciphertext, []byte("mcp-gateway/secret"+tag))
	if err != nil {
		return nil, errIntegrity
	}
	return value, nil
}

// Java's CanonicalJson uses UTF-16 key order, uppercase control escapes,
// unescaped Unicode, and plain decimal numbers. Treat ambiguous or excessive
// input as a failed verification, never reinterpret it as another row.
type rowFields = map[string]any

func (r *legacyReader) verify(table, id string, version int64, fields rowFields, signature []byte) bool {
	if len(signature) != sha256.Size || version < 0 || !utf8.ValidString(id) || strings.ContainsRune(id, 0) {
		return false
	}
	data, ok := canonicalLegacy(rowFields{"t": table, "id": id, "v": version, "f": fields})
	if !ok {
		return false
	}
	defer clear(data)
	mac := hmac.New(sha256.New, r.rowKey)
	mac.Write(data)
	return hmac.Equal(signature, mac.Sum(nil))
}

func decodeLegacy(raw []byte) (any, bool) {
	if len(raw) > 8<<20 || !jsontext.Value(raw).IsValid() {
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value any
	err := dec.Decode(&value)
	return value, err == nil
}

func canonicalLegacy(v any) ([]byte, bool) {
	var b bytes.Buffer
	ok := writeLegacy(&b, v, 0)
	return b.Bytes(), ok
}

func writeLegacy(b *bytes.Buffer, v any, depth int) bool {
	if depth > 96 || b.Len() > 16<<20 {
		return false
	}
	switch x := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		b.WriteString(strconv.FormatBool(x))
	case int64:
		b.WriteString(strconv.FormatInt(x, 10))
	case int:
		b.WriteString(strconv.Itoa(x))
	case string:
		if !utf8.ValidString(x) {
			return false
		}
		b.WriteByte('"')
		for _, c := range x {
			switch c {
			case '"', '\\':
				b.WriteByte('\\')
				b.WriteRune(c)
			case '\n':
				b.WriteString(`\n`)
			case '\r':
				b.WriteString(`\r`)
			case '\t':
				b.WriteString(`\t`)
			case '\b':
				b.WriteString(`\b`)
			case '\f':
				b.WriteString(`\f`)
			default:
				if c < 32 {
					const digits = "0123456789ABCDEF"
					b.WriteString(`\u00`)
					b.WriteByte(digits[c>>4])
					b.WriteByte(digits[c&15])
				} else {
					b.WriteRune(c)
				}
			}
		}
		b.WriteByte('"')
	case json.Number:
		if !strings.ContainsAny(string(x), ".Ee") {
			if x == "-0" {
				b.WriteByte('0')
			} else {
				b.WriteString(string(x))
			}
		} else {
			f, err := x.Float64()
			if err != nil {
				return false
			}
			if f == 0 {
				b.WriteByte('0')
			} else {
				b.WriteString(strconv.FormatFloat(f, 'f', -1, 64))
			}
		}
	case []any:
		b.WriteByte('[')
		for n, part := range x {
			if n != 0 {
				b.WriteByte(',')
			}
			if !writeLegacy(b, part, depth+1) {
				return false
			}
		}
		b.WriteByte(']')
	case rowFields:
		keys := make([]string, 0, len(x))
		for key := range x {
			keys = append(keys, key)
		}
		slices.SortFunc(keys, func(a, b string) int { return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b))) })
		b.WriteByte('{')
		for n, key := range keys {
			if n != 0 {
				b.WriteByte(',')
			}
			if !writeLegacy(b, key, depth+1) {
				return false
			}
			b.WriteByte(':')
			if !writeLegacy(b, x[key], depth+1) {
				return false
			}
		}
		b.WriteByte('}')
	default:
		return false
	}
	return true
}
