package grai

import (
	"os"
	"path/filepath"
	"strings"
)

// These owner-only fingerprints are brakes on automatic registration.
// They cannot authorize a request. Only GRAI can do that.
func registration(profile string) string { return filepath.Join(profile, "grai-default.registration") }

func fingerprint(path, expected string) bool {
	st, err := os.Lstat(path)
	if err != nil || st.Size() != 64 || !privatePath(path, 0) {
		return false
	}
	data, err := os.ReadFile(path)
	return err == nil && string(data) == expected
}

func remember(path, value string) bool {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return false
	}
	_, err = f.WriteString(value)
	syncErr := f.Sync()
	return f.Close() == nil && err == nil && syncErr == nil
}

func homeKey(shared string) string {
	st, err := os.Lstat(filepath.Join(shared, "grai.db"))
	if err != nil || !st.Mode().IsRegular() || fileIdentity(st) == "" {
		return ""
	}
	return digest([]byte(version + "\x00" + shared + "\x00" + fileIdentity(st)))
}
func knownHome(profile, shared string) bool {
	return privatePath(profile, os.ModeDir) && fingerprint(registration(profile)+".home", homeKey(shared))
}

func registrationAllowed(profile, shared, vault string, grants []grant, first bool) bool {
	if grants == nil || vault == "" {
		return false
	}
	var id string
	for _, g := range grants {
		if g.Name == "" || g.ID == "" || g.GrantID != g.ID || g.EndpointID == "" || g.Endpoint == "" || g.Status != "active" && g.Status != "revoked" {
			return false
		}
		if !strings.EqualFold(g.Name, "gaterook") {
			continue
		}
		if g.EndpointID != "ep_default" && g.Endpoint != "default" {
			continue
		}
		if g.EndpointID != "ep_default" || g.Endpoint != "default" || id != "" {
			return false
		}
		id = g.ID
	}
	active := authorized(grants)
	if profile == "" {
		return active
	}
	if !privatePath(profile, os.ModeDir) {
		return false
	}
	path := registration(profile)
	key := homeKey(shared)
	if key == "" || !fingerprint(path+".home", key) && !remember(path+".home", key) {
		return false
	}
	identity := digest([]byte(vault + "\x00ep_default"))
	if id == "" {
		// Reserve the one first-use attempt before initialize can register.
		// Never repeat an uncertain request or replace a missing grant.
		return first && absent(path+".grant") && remember(path, identity)
	}
	if !fingerprint(path, identity) && !remember(path, identity) {
		return false
	}
	scope := digest([]byte(identity + "\x00" + id))
	return (fingerprint(path+".grant", scope) || remember(path+".grant", scope)) && active
}
