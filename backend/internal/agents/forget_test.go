package agents

import (
	"context"
	"crypto/md5"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// One conversation is deleted, with that of its subagent and of the subagent's own one. The
// other one stays.
const (
	goneChat   = "0a1b2c3d-1111-4000-8000-00000000000a"
	goneHelper = "0a1b2c3d-2222-4000-8000-00000000000b"
	goneSecond = "0a1b2c3d-3333-4000-8000-00000000000c"
	keptChat   = "0a1b2c3d-4444-4000-8000-00000000000d"
)

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0700), os.WriteFile(path, []byte(text), 0600)); err != nil {
		t.Fatal(err)
	}
}

// database leaves one behind like an app that was ended: its journal still has everything.
func database(t *testing.T, path string, statements ...string) {
	t.Helper()
	draft := filepath.Join(t.TempDir(), "draft")
	db, err := sql.Open("sqlite", draft)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, statement := range append([]string{"PRAGMA journal_mode=WAL", "PRAGMA wal_autocheckpoint=0"}, statements...) {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(statement, err)
		}
	}
	for _, part := range []string{"", "-wal"} {
		raw, err := os.ReadFile(draft + part)
		if err != nil {
			t.Fatal(err)
		}
		write(t, path+part, string(raw))
	}
}

// forget deletes sessions and returns what turned out to belong to them.
func forget(ctx context.Context, id, base string, sessions ...string) (names []string, err error) {
	err = Forget(ctx, id, base, sessions, func(found []string) error {
		names = found
		return nil
	})
	return names, err
}

func rows(t *testing.T, path, query string) (list []string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := each(t.Context(), db, func(v string) { list = append(list, v) }, query); err != nil {
		t.Fatal(err)
	}
	return list
}

// contents reads all files of a folder. An empty folder counts as well.
func contents(t *testing.T, dir string) map[string]string {
	t.Helper()
	all := map[string]string{}
	filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err == nil {
			name, _ := filepath.Rel(dir, path)
			if entry.IsDir() {
				all[name+"/"] = ""
				return nil
			}
			var raw []byte
			// Codex puts copies of itself there.
			if st, e := entry.Info(); e == nil && st.Size() < 64<<20 {
				raw, err = os.ReadFile(path)
			}
			all[name] = string(raw)
		}
		// A deletion can go on meanwhile.
		if err != nil && !os.IsNotExist(err) {
			t.Error(err)
		}
		return nil
	})
	return all
}

// traces names what still tells of the deleted conversations.
func traces(t *testing.T, dir string) (found []string) {
	for name, text := range contents(t, dir) {
		for _, word := range []string{"secret", goneChat, goneHelper, goneSecond} {
			if strings.Contains(name, word) || strings.Contains(text, word) {
				found = append(found, word+" in "+name)
			}
		}
	}
	slices.Sort(found)
	return found
}

// turnOf is how the state of a Cursor session names the folder of a turn.
func turnOf(number string) string {
	address := "file://" + cursorWork + number
	return "J" + string(rune(len(address))) + address + "P"
}

// What each app leaves of the conversations. The signed apps were watched doing this.
var records = map[string]func(t *testing.T, dir string){
	"codex": func(t *testing.T, dir string) {
		for _, id := range []string{goneChat, goneHelper} {
			write(t, dir+"/sessions/2026/12/25/rollout-2026-12-25T12-00-00-"+id+".jsonl", "secret words")
			write(t, dir+"/thread-writer-locks/"+id+".lock", "")
		}
		write(t, dir+"/archived_sessions/rollout-2026-12-24T12-00-00-"+goneSecond+".jsonl", "secret words")
		write(t, dir+"/sessions/2026/12/25/rollout-2026-12-25T13-00-00-"+keptChat+".jsonl", "other words")
		database(t, dir+"/state_5.sqlite",
			"CREATE TABLE threads (id TEXT PRIMARY KEY, first_user_message TEXT)",
			"CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY)",
			"INSERT INTO threads VALUES ('"+goneChat+"', 'secret words'), ('"+keptChat+"', 'other words')",
			"INSERT INTO thread_spawn_edges VALUES ('"+goneChat+"', '"+goneHelper+"'), ('"+goneHelper+"', '"+goneSecond+"')")
		database(t, dir+"/thread_history_1.sqlite",
			"CREATE TABLE thread_items (thread_id TEXT, item_json TEXT)",
			"INSERT INTO thread_items VALUES ('"+goneChat+"', 'secret words'), ('"+goneSecond+"', 'secret words'), ('"+keptChat+"', 'other words')")
	},
	claudeID: func(t *testing.T, dir string) {
		for id, text := range map[string]string{goneChat: "secret words", keptChat: "other words"} {
			project := dir + "/projects/-home-claude-desktop-session-" + id
			write(t, project+"/"+id+".jsonl", text)
			write(t, project+"/"+id+"/subagents/agent-1.jsonl", text)
			write(t, project+"/"+id+"/tool-results/1.txt", text)
			write(t, dir+"/Library/Caches/claude-cli-nodejs/-home-claude-desktop-session-"+id+"/mcp-logs-gaterook/1.jsonl", text)
			write(t, dir+"/sessions/"+id[9:13]+".json", `{"sessionId":"`+id+`","name":"`+text+`"}`)
			if err := os.Mkdir(dir+"/session-"+id, 0700); err != nil {
				t.Fatal(err)
			}
		}
		write(t, dir+"/.credentials.json", "sign-in")
	},
	"cursor": func(t *testing.T, dir string) {
		write(t, dir+"/.cursor/acp-sessions/"+goneChat+"/meta.json", `{"title":"secret words"}`)
		database(t, dir+"/.cursor/acp-sessions/"+goneChat+"/store.db",
			"CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)",
			// Someone pasted the address of a turn of the other conversation.
			"INSERT INTO blobs VALUES ('1', CAST('"+turnOf("1")+turnOf("4294967295")+"' AS BLOB)), ('2', 'secret words about file://"+cursorWork+"3')")
		write(t, dir+"/.cursor/projects/private-tmp-gr-acp-1/agent-tools/1.txt", "secret words")
		write(t, dir+"/.cursor/projects/private-tmp-gr-acp-4294967295/agent-transcripts/"+goneChat+"/subagents/"+goneHelper+".jsonl", "secret words")
		write(t, dir+"/.cursor/chats/"+fmt.Sprintf("%x", md5.Sum([]byte(cursorWork+"4294967295")))+"/"+goneHelper+"/store.db", "secret words")
		database(t, dir+"/.cursor/acp-sessions/"+keptChat+"/store.db",
			"CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)", "INSERT INTO blobs VALUES ('1', CAST('"+turnOf("3")+"other words' AS BLOB))")
		write(t, dir+"/.cursor/projects/private-tmp-gr-acp-3/agent-tools/1.txt", "other words")
		write(t, dir+"/.cursor/auth.json", "sign-in")
	},
	"copilot": func(t *testing.T, dir string) {
		for id, text := range map[string]string{goneChat: "secret words", keptChat: "other words"} {
			write(t, dir+"/.copilot/session-state/"+id+"/events.jsonl", text)
			write(t, dir+"/.copilot/session-state/.session-operation-locks/"+id+".lock", "")
			write(t, dir+"/.copilot/logs/process-"+id[9:13]+".log", "session "+id+": "+text)
		}
		database(t, dir+"/.copilot/session-store.db",
			"CREATE TABLE sessions (id TEXT PRIMARY KEY, summary TEXT)",
			"CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES sessions(id), user_message TEXT)",
			"CREATE VIRTUAL TABLE search_index USING fts5(content, session_id UNINDEXED)",
			"INSERT INTO sessions VALUES ('"+goneChat+"', 'secret words'), ('"+keptChat+"', 'other words')",
			"INSERT INTO turns (session_id, user_message) VALUES ('"+goneChat+"', 'secret words'), ('"+keptChat+"', 'other words')",
			"INSERT INTO search_index VALUES ('secret words', '"+goneChat+"'), ('other words', '"+keptChat+"')")
		write(t, dir+"/.copilot/config.json", "sign-in")
	},
	"antigravity": func(t *testing.T, dir string) {
		dir += "/.gemini/antigravity-cli"
		for _, id := range []string{goneChat, goneHelper, goneSecond} {
			write(t, dir+"/brain/"+id+"/.system_generated/logs/transcript.jsonl", "secret words")
			write(t, dir+"/conversations/"+id+".db", "secret words")
			write(t, dir+"/conversations/"+id+".db-wal", "secret words")
			write(t, dir+"/annotations/"+id+".pbtxt", "")
		}
		// The app writes this down as a file, in the database, or both.
		write(t, dir+"/brain/"+goneChat+"/.system_generated/subagents/"+goneHelper+".json", `{"role":"secret words"}`)
		write(t, dir+"/brain/"+keptChat+"/.system_generated/logs/transcript.jsonl", "other words")
		write(t, dir+"/conversations/"+keptChat+".db", "other words")
		database(t, dir+"/conversation_summaries.db",
			"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT)",
			"INSERT INTO conversation_summaries VALUES ('"+goneChat+"', '', 'secret words'), ('"+goneSecond+"', '"+goneHelper+"', 'secret words'), ('"+keptChat+"', '', 'other words')")
		for _, list := range []string{"jetbox_summaries_proto.pb", "jetbox_summaries_proto.pb." + keptChat + ".tmp", "cache/conversation_metadata.json"} {
			write(t, dir+"/"+list, goneChat+": secret words, "+keptChat+": other words")
		}
		write(t, dir+"/log/acp-worker-1.log", goneChat+" is now called secret words")
		write(t, dir+"/log/acp-worker-2.log", keptChat+" is now called other words")
		write(t, dir+"/antigravity-oauth-token", "sign-in")
	},
}

func TestADeletedConversationLeavesNoText(t *testing.T) {
	for id, lay := range records {
		t.Run(id, func(t *testing.T) {
			base := filepath.Join(temp(t), "codex")
			dir := privateProfile(id, base)
			lay(t, dir)
			before := contents(t, dir)
			if len(traces(t, dir)) < 6 {
				t.Fatal("nothing to delete", traces(t, dir))
			}
			for range 2 {
				if _, err := forget(t.Context(), id, base, "no-uuid", "cli:0123456789abcdef:"+goneChat); err != nil {
					t.Fatal(err)
				}
				if left := traces(t, dir); len(left) != 0 {
					t.Fatal(left)
				}
			}
			after := contents(t, dir)
			for name, text := range before {
				own := strings.Contains(text, "secret") || strings.Contains(name, goneChat) || strings.Contains(name, goneHelper) || strings.Contains(name, goneSecond)
				if _, there := after[name]; !there && !own && !strings.HasSuffix(name, "/") && !strings.HasSuffix(name, "-wal") ||
					!own && !strings.Contains(name, "sqlite") && !strings.Contains(name, ".db") && after[name] != text {
					t.Errorf("%s changed: %q", name, after[name])
				}
			}
			for file, queries := range map[string][]string{
				"state_5.sqlite":                                    {"SELECT id || ' ' || first_user_message FROM threads"},
				"thread_history_1.sqlite":                           {"SELECT thread_id || ' ' || item_json FROM thread_items"},
				".copilot/session-store.db":                         {"SELECT id || ' ' || summary FROM sessions", "SELECT session_id || ' ' || user_message FROM turns", "SELECT session_id || ' ' || content FROM search_index WHERE search_index MATCH 'words'"},
				".gemini/antigravity-cli/conversation_summaries.db": {"SELECT conversation_id || ' ' || title FROM conversation_summaries"},
			} {
				if _, ok := before[file]; !ok {
					continue
				}
				for _, query := range queries {
					if got := rows(t, filepath.Join(dir, file), query); !slices.Equal(got, []string{keptChat + " other words"}) {
						t.Error(query, got)
					}
				}
			}
		})
	}
}

// Codex can have its databases open for another thread, which keeps their journals alive.
func TestForgetEmptiesTheJournalOfAnOpenDatabase(t *testing.T) {
	base := filepath.Join(temp(t), "codex")
	records["codex"](t, base)
	for _, name := range []string{"state_5.sqlite", "thread_history_1.sqlite"} {
		db, err := sql.Open("sqlite", filepath.Join(base, name))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := db.QueryRow("SELECT count(*) FROM sqlite_schema").Scan(new(int)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := forget(t.Context(), "codex", base, goneChat); err != nil || len(traces(t, base)) != 0 {
		t.Fatal(err, traces(t, base))
	}
}

func TestOnlyTheWholeIdentifierCounts(t *testing.T) {
	for name, want := range map[string]bool{
		goneChat: true, goneChat + ".db-wal": true, "session-" + goneChat: true, "rollout-2026-12-25T12-00-00-" + goneChat + ".jsonl": true, "a_" + goneChat + "_b": true,
		goneChat + "0": false, "a" + goneChat: false, "Z" + goneChat + ".db": false, strings.ToUpper(goneChat): false, goneChat[:35]: false, goneChat[:35] + "b": false,
		strings.ReplaceAll(goneChat, "-", ""): false, "": false,
	} {
		if carries(name, goneChat) != want {
			t.Error(name)
		}
	}
	base := filepath.Join(temp(t), "codex")
	dir := privateProfile("cursor", base)
	for _, name := range []string{goneChat + "0", "a" + goneChat, strings.ToUpper(goneChat), goneChat[:35]} {
		write(t, dir+"/.cursor/acp-sessions/"+name+"/meta.json", "other words")
	}
	before := contents(t, dir)
	// Nothing that is less than an identifier is ever looked for.
	for _, session := range []string{goneChat, "", "key:", "key:.cursor", "key:" + goneChat[:35], "key:../" + goneChat, "key:*"} {
		if _, err := forget(t.Context(), "cursor", base, session); err != nil {
			t.Error(session, err)
		}
	}
	if !maps.Equal(contents(t, dir), before) {
		t.Error("deleted something else", contents(t, dir))
	}
}

// The folder of an app can be written by the app, and GateRook has more rights than that.
func TestForgetStaysInTheFolderOfTheApp(t *testing.T) {
	outside, base := temp(t), filepath.Join(temp(t), "codex")
	write(t, outside+"/"+goneChat+"/kept.txt", "other words")
	write(t, outside+"/notes.json", goneChat)
	database(t, outside+"/base", "CREATE TABLE threads (id TEXT)", "INSERT INTO threads VALUES ('"+goneChat+"')")
	before := contents(t, outside)
	link := func(target, path string) {
		t.Helper()
		if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0700), os.Symlink(target, path)); err != nil {
			t.Fatal(err)
		}
	}
	link(outside+"/base", base+"/state_5.sqlite")
	// The driver of SQLite reads what follows a question mark as settings.
	link(outside+"/base", base+"/x")
	write(t, base+"/x?.sqlite", "")
	write(t, base+"/y?_pragma=user_version;ATTACH '"+strings.ReplaceAll(outside, "/", "%2F")+"%2Fnew' AS o;CREATE TABLE o.t(a) --.sqlite", "")
	link(outside+"/"+goneChat, base+"/sessions/"+goneChat)
	link(outside, base+"/sessions/2026")
	link(outside+"/notes.json", filepath.Join(filepath.Dir(base), claudeID, "sessions", "1.json"))
	for _, id := range []string{"codex", claudeID} {
		if _, err := forget(t.Context(), id, base, goneChat); err != nil {
			t.Fatal(id, err)
		}
	}
	if !maps.Equal(contents(t, outside), before) {
		t.Fatal("changed something outside", contents(t, outside))
	}
	if _, err := os.Lstat(base + "/sessions/" + goneChat); !os.IsNotExist(err) {
		t.Error("the link is still there", err)
	}
	// SQLite has to refuse these itself. It would write into the journal and empty it.
	for _, part := range []string{"-wal", "-shm", "-journal"} {
		name := base + "/thread_history_1.sqlite"
		database(t, name, "CREATE TABLE thread_items (thread_id TEXT)", "INSERT INTO thread_items VALUES ('"+goneChat+"')")
		os.Remove(name + part)
		link(outside+"/notes.json", name+part)
		if _, err := forget(t.Context(), "codex", base, goneChat); err == nil || !maps.Equal(contents(t, outside), before) {
			t.Error("followed a link beside a database", part, err)
		}
		os.Remove(name + part)
	}
	link(outside, filepath.Join(filepath.Dir(base), "cursor"))
	if _, err := forget(t.Context(), "cursor", base, goneChat); err != unavailable || !maps.Equal(contents(t, outside), before) {
		t.Error("followed a link to the folder itself", err)
	}
	for _, id := range []string{"copilot", "another"} {
		if _, err := forget(t.Context(), id, base, goneChat); err != nil {
			t.Error("an app without a folder", id, err)
		}
	}
}

// Antigravity remembers all conversations while it works on one, and writes them down again.
func TestForgetOutlastsAnAppAtWork(t *testing.T) {
	base := filepath.Join(temp(t), "codex")
	dir := privateProfile("antigravity", base)
	own := dir + "/.gemini/antigravity-cli"
	records["antigravity"](t, dir)
	_, leave, err := providers["antigravity"].scratch(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	var names []string
	forgotten := make(chan error, 1)
	begin := func(sessions ...string) {
		go func() {
			found, err := forget(ctx, "antigravity", base, sessions...)
			names = append(names, found...)
			forgotten <- err
		}()
		time.Sleep(300 * time.Millisecond)
	}
	begin(goneChat)
	for _, id := range []string{goneChat, goneHelper, goneSecond} {
		if _, err := os.Lstat(own + "/brain/" + id); !os.IsNotExist(err) {
			t.Error("waits for the app with everything", id, err)
		}
	}
	if text, err := os.ReadFile(own + "/jetbox_summaries_proto.pb"); err != nil || !strings.Contains(string(text), "secret") {
		t.Error("takes a list away that the app is using", err)
	}
	// GateRook ends first. Now nothing but the names leads to a subagent any more.
	stop()
	if err := <-forgotten; !errors.Is(err, context.Canceled) || !slices.Equal(names, []string{goneHelper, goneSecond}) {
		t.Fatal(names, err)
	}
	write(t, own+"/cache/conversation_metadata.json", goneSecond+": secret words")
	write(t, own+"/brain/"+goneSecond+"/log.txt", "secret words")
	ctx = t.Context()
	begin(append([]string{goneChat}, names...)...)
	select {
	case err := <-forgotten:
		t.Fatal("the app is still at work", err)
	case <-time.After(time.Second):
	}
	leave()
	if err := <-forgotten; err != nil || len(traces(t, dir)) != 0 {
		t.Fatal(err, traces(t, dir))
	}
}

func TestNothingIsDeletedBeforeItsNamesAreKept(t *testing.T) {
	for _, id := range []string{"codex", "cursor", "antigravity"} {
		base := filepath.Join(temp(t), "codex")
		dir := privateProfile(id, base)
		records[id](t, dir)
		before, full := traces(t, dir), errors.New("full")
		if err := Forget(t.Context(), id, base, []string{goneChat}, func([]string) error { return full }); err != full {
			t.Error(id, err)
		}
		after := traces(t, dir)
		if missing := slices.DeleteFunc(before, func(name string) bool { return slices.Contains(after, name) }); len(missing) != 0 {
			t.Error(id, "deleted", missing)
		}
	}
}

// What belongs to a conversation that goes on is never left over, whatever its files are called.
func TestRecordsWithoutASession(t *testing.T) {
	for id, lay := range records {
		first, second := []string{goneChat}, []string{keptChat}
		if id == "codex" || id == "antigravity" {
			// The subagents have conversations of their own.
			first = append(first, goneHelper, goneSecond)
		}
		for binding, base := range map[string]string{"": "codex", "cli:": "cli-defaults/codex", "extra:": "additional/codex"} {
			root := temp(t)
			dir := privateProfile(id, filepath.Join(root, base))
			lay(t, dir)
			// Only the name at the end counts. These have it elsewhere, or one that resembles it.
			for _, other := range []string{"projects/-" + goneSecond + "-session-" + keptChat, "projects/-session-a" + goneSecond, "session-" + goneSecond + "0", "sessions/2026/12/25/" + goneSecond + "-notes",
				".cursor/projects/private-tmp-gr-acp-9", ".cursor/acp-sessions/" + strings.ToUpper(goneSecond), ".copilot/session-state/" + goneSecond[:35], ".gemini/antigravity-cli/brain/tempmediaStorage"} {
				write(t, filepath.Join(dir, other, "a.txt"), "other words")
			}
			all := AllRecords(filepath.Join(root, "codex"))
			if len(all) != 1 || all[0].Agent != id || all[0].Binding != binding {
				t.Fatal(id, binding, all)
			}
			for name, c := range map[string]struct{ sessions, want []string }{
				"one goes on":       {[]string{"cli:0123:" + keptChat}, first},
				"the other goes on": {[]string{goneChat}, second},
				"both go on":        {[]string{keptChat, goneChat}, nil},
				"none goes on":      {[]string{"", "key:", "key:no-uuid"}, slices.Concat(first, second)},
			} {
				got, err := all[0].Except(t.Context(), c.sessions)
				slices.Sort(got)
				if want := slices.Sorted(slices.Values(c.want)); err != nil || !slices.Equal(got, want) {
					t.Errorf("%s, %s: %v instead of %v, %v", id, name, got, want, err)
				}
			}
		}
	}
}

// Only its database tells which subagents belong to a conversation that goes on.
func TestNothingIsLeftOverWhereTheRestIsUnclear(t *testing.T) {
	for id, name := range map[string]string{"codex": "state_5.sqlite", "antigravity": ".gemini/antigravity-cli/conversation_summaries.db"} {
		for what, change := range map[string]func(path string){
			"missing":              func(string) {},
			"damaged":              func(path string) { write(t, path, "no database, but a file that is long enough for one") },
			"built in another way": func(path string) { database(t, path, "CREATE TABLE another (id TEXT)") },
		} {
			base := filepath.Join(temp(t), "codex")
			dir := privateProfile(id, base)
			records[id](t, dir)
			for _, part := range []string{"", "-wal"} {
				if err := os.Remove(filepath.Join(dir, name+part)); err != nil {
					t.Fatal(err)
				}
			}
			change(filepath.Join(dir, name))
			all := AllRecords(base)
			if names, err := all[0].Except(t.Context(), []string{keptChat}); err == nil || names != nil {
				t.Error(id, what, names, err)
			}
			// Without such a conversation there is nothing to find out.
			if names, err := all[0].Except(t.Context(), []string{"0a1b2c3d-9999-4000-8000-000000000000"}); err != nil || len(names) != 4 {
				t.Error(id, what, names, err)
			}
		}
	}
	outside, base := temp(t), filepath.Join(temp(t), "codex")
	records["cursor"](t, outside)
	if err := os.Symlink(outside, filepath.Join(filepath.Dir(base), "cursor")); err != nil {
		t.Fatal(err)
	}
	if all := AllRecords(base); len(all) != 1 || len(all[0].names) != 0 {
		t.Error("followed a link to the folder of an app", all)
	} else if _, err := all[0].Except(t.Context(), nil); err != unavailable {
		t.Error("says that nothing is left over in a folder that it has not seen", err)
	}
}
