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
	// "0.7.1" is part of the stored format, not the version of this GRAI.
	return digest([]byte("0.7.1\x00" + shared + "\x00" + fileIdentity(st)))
}

func vaultKey(vault string) string { return digest([]byte(vault + "\x00ep_default")) }

// A new vault means that GRAI was removed and set up again. It has no decision
// about this workspace yet, so the fingerprints of the previous one must not
// block the first registration. A grant or a revocation in it still counts.
func forgetReplaced(profile, vault string) {
	path := registration(profile)
	if vault == "" || absent(path) || fingerprint(path, vaultKey(vault)) {
		return
	}
	for _, name := range []string{path + ".grant", path + ".home", path} {
		os.Remove(name)
	}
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
	identity := vaultKey(vault)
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
