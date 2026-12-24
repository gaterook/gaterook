package agents

import (
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/gaterook/gaterook/backend/internal/ipc"
)

// fileState differs after any change to a regular file, also one that puts the
// size and the modification time back: only the system sets the change time.
func fileState(st os.FileInfo) string {
	meta, ok := st.Sys().(*syscall.Stat_t)
	if !ok || !st.Mode().IsRegular() {
		return ""
	}
	return fmt.Sprintf("%d:%d:%d:%d:%d:%d:%d:%d", meta.Dev, meta.Ino, meta.Ctimespec.Sec,
		meta.Ctimespec.Nsec, meta.Birthtimespec.Sec, meta.Birthtimespec.Nsec, meta.Mode, meta.Size)
}

// agyLogin is what the sign-in file tells about its account: the address in it and
// the exact state of the file.
type agyLogin struct{ address, generation string }

// account names the login while nobody has asked the CLI. The CLI writes the file
// again with every renewed token, so its state counts only when there is no address.
func (l agyLogin) account() string { return cmp.Or(l.address, l.generation) }

// same tells whether l and after belong to one account.
func (l agyLogin) same(after agyLogin) bool {
	return l == after || l.address != "" && l.address == after.address
}

// The signed CLI can confirm authenticated usage without naming the user. It keeps
// the address of the account in the same file as its tokens. Only the address is
// taken out of it.
func readAgyLogin(dir string) (agyLogin, error) {
	path := filepath.Join(dir, antigravityAuth)
	if usesCLIAccount(dir) {
		var err error
		path, err = localAuth(dir, "antigravity")
		if err != nil {
			return agyLogin{}, identityUnavailable
		}
	} else {
		base, err := os.Lstat(dir)
		if err != nil || !base.IsDir() || !authOwner(base) || base.Mode().Perm()&0077 != 0 || authDirectory(filepath.Dir(path), "") != nil {
			return agyLogin{}, identityUnavailable
		}
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return agyLogin{}, identityUnavailable
	}
	defer file.Close()
	st, err := file.Stat()
	if err != nil || !st.Mode().IsRegular() || !authOwner(st) || !singleLink(st) ||
		st.Mode().Perm()&0077 != 0 || st.Mode().Perm()&0400 == 0 || st.Size() <= 0 || st.Size() > 1<<20 {
		return agyLogin{}, identityUnavailable
	}
	key := sessionKey(Request{Agent: "antigravity", Profile: dir}, fileState(st))
	login := agyLogin{generation: strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(key, localBinding), extraBinding), ":")}
	raw, err := io.ReadAll(io.LimitReader(file, 1<<20))
	defer clear(raw)
	var saved struct {
		Email string `json:"id_token_email"`
	}
	if err == nil && json.Unmarshal(raw, &saved) == nil && providerAddress.MatchString(saved.Email) {
		login.address = strings.ToLower(saved.Email)
	}
	return login, nil
}

// Accept only a complete successful usage report from the verified runner.
// A partial identity or a conflicting value cannot fall back to a profile.
// The report also brings texts for people, such as a table of the limits. They
// change with the usage and say nothing about the account, so no text and no
// further field may end a sign-in.
func agyIdentity(dir string, login agyLogin, raw []byte) (string, error) {
	var fields map[string]json.RawMessage
	var report struct {
		Email, Account, User, Error json.RawMessage
		Status                      string
		Conversation                *string  `json:"conversation_id"`
		Duration                    *float64 `json:"duration_seconds"`
		Turns                       *int     `json:"num_turns"`
		Usage                       struct {
			Input    *int64 `json:"input_tokens"`
			Output   *int64 `json:"output_tokens"`
			Thinking *int64 `json:"thinking_tokens"`
			Cache    *int64 `json:"cache_read_tokens"`
			Total    *int64 `json:"total_tokens"`
		}
		Command struct {
			Name string
			Data struct {
				Groups []struct {
					Name    string
					Buckets []map[string]json.RawMessage
				}
			}
		}
	}
	if login == (agyLogin{}) || ipc.Decode(raw, &fields) != nil || json.Unmarshal(raw, &report) != nil ||
		report.Status != "SUCCESS" || report.Error != nil ||
		report.Command.Name != "usage" || len(report.Command.Data.Groups) == 0 ||
		report.Conversation == nil || *report.Conversation != "" ||
		report.Duration == nil || *report.Duration < 0 || report.Turns == nil || *report.Turns < 0 {
		return "", identityUnavailable
	}
	u := report.Usage
	for _, n := range []*int64{u.Input, u.Output, u.Thinking, u.Cache, u.Total} {
		if n == nil || *n < 0 {
			return "", identityUnavailable
		}
	}
	for _, group := range report.Command.Data.Groups {
		if strings.TrimSpace(group.Name) == "" || group.Buckets == nil {
			return "", identityUnavailable
		}
		for _, bucket := range group.Buckets {
			if len(bucket) == 0 {
				return "", identityUnavailable
			}
		}
	}
	email := ""
	for field, value := range map[string]json.RawMessage{"email": report.Email, "account": report.Account, "user": report.User} {
		if value == nil {
			continue
		}
		var address string
		if field != "email" && value[0] == '{' {
			var nested struct{ Email string }
			if json.Unmarshal(value, &nested) != nil {
				return "", identityUnavailable
			}
			address = nested.Email
		} else if field == "user" || json.Unmarshal(value, &address) != nil {
			return "", identityUnavailable
		}
		if !providerAddress.MatchString(address) || email != "" && address != email {
			return "", identityUnavailable
		}
		email = address
	}
	after, err := readAgyLogin(dir)
	if err != nil || !login.same(after) || email != "" && login.address != "" && !strings.EqualFold(email, login.address) {
		return "", identityUnavailable
	}
	if email = cmp.Or(login.address, email); email != "" {
		return email, nil
	}
	label := "Profile-"
	if usesCLIAccount(dir) {
		label = "CLI-"
	}
	return label + login.generation[:12] + "\x00" + login.generation, nil
}
