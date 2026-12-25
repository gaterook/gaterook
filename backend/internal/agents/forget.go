package agents

import (
	"bytes"
	"context"
	"crypto/md5"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// An app records every conversation in the folder that GateRook has for it. Most of these files
// carry the identifier of the conversation in their name. The others are here.
var recorded = map[string]struct {
	// Databases with rows about every conversation.
	databases string
	// Files that name a conversation only inside: notes and logs of a process that served it
	// alone, and lists of all conversations, which the app makes again from what is left.
	notes []string
}{
	"codex":   {databases: "*.sqlite"},
	claudeID:  {notes: []string{"sessions/*.json"}},
	"cursor":  {},
	"copilot": {databases: ".copilot/*.db", notes: []string{".copilot/logs/*.log"}},
	"antigravity": {databases: ".gemini/antigravity-cli/*.db", notes: []string{".gemini/antigravity-cli/log/*.log",
		".gemini/antigravity-cli/jetbox_summaries_proto.pb*", ".gemini/antigravity-cli/cache/*.json*"}},
}

// inUse has a lock for each folder. The processes of the app share it, and a deletion that has
// to last needs it alone.
var inUse sync.Map

func folderLock(dir string) *sync.RWMutex {
	lock, _ := inUse.LoadOrStore(dir, new(sync.RWMutex))
	return lock.(*sync.RWMutex)
}

// enter is called before an app starts in its folder. The app has ended when leave is called.
func enter(dir string) (leave func()) {
	lock := folderLock(dir)
	lock.RLock()
	return sync.OnceFunc(lock.RUnlock)
}

// appFolder is a folder of an app from which conversations are deleted.
type appFolder struct {
	id, dir string
	root    *os.Root
}

// Forget deletes what an app has recorded of these sessions and of the subagents that worked in
// them. The app does not have to be installed or signed in any more. What is gone already is no
// error, so an interrupted deletion can be repeated.
//
// Most goes at once. But an app that works on another conversation remembers all of them, and
// writes some of it again. Forget therefore returns only after a deletion during which no
// process of the app was in the folder.
func Forget(ctx context.Context, id, profile string, sessions []string) error {
	var list []string
	for _, session := range sessions {
		if name := session[strings.LastIndexByte(session, ':')+1:]; uuid.MatchString(name) {
			list = append(list, name)
		}
	}
	if len(list) == 0 || !Supported(id) || ctx.Err() != nil {
		return ctx.Err()
	}
	dir := privateProfile(id, profile)
	real, err := filepath.EvalSymlinks(dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || real != dir {
		return unavailable
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return unavailable
	}
	defer root.Close()
	f := appFolder{id, dir, root}
	list, err = f.withSubagents(ctx, list)
	lock := folderLock(dir)
	for waited := false; !lock.TryLock(); waited = true {
		if !waited {
			f.drop(ctx, list)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	defer lock.Unlock()
	return errors.Join(err, f.drop(ctx, list))
}

func (f appFolder) drop(ctx context.Context, list []string) error {
	names, err := f.named(ctx, list)
	if f.id == "codex" && len(names) > 0 {
		f.askCodex(ctx, list)
	}
	err = errors.Join(err, f.dropNotes(list))
	for _, name := range names {
		err = errors.Join(err, f.root.RemoveAll(name))
	}
	return errors.Join(err, f.dropRows(ctx, list))
}

// askCodex lets a signed-in Codex delete the threads itself, because a later version may keep
// more of them than GateRook knows. What it leaves goes afterwards in any case.
func (f appFolder) askCodex(ctx context.Context, list []string) error {
	if _, _, err := codexCredential(f.dir); err != nil {
		return err
	}
	exe, err := verifiedCodex(ctx)
	if err != nil {
		return err
	}
	p, err := start(ctx, exe, f.dir)
	if err != nil {
		return err
	}
	defer p.close()
	for _, thread := range list {
		var answer json.RawMessage
		err = errors.Join(err, p.call("thread/delete", fields{"threadId": thread}, &answer))
	}
	return err
}

// withSubagents adds the conversations that the subagents had, each after the one that began it.
func (f appFolder) withSubagents(ctx context.Context, list []string) (all []string, failed error) {
	var file, query string
	switch f.id {
	case "codex":
		file, query = "state_*.sqlite", "SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?"
	case "antigravity":
		file, query = ".gemini/antigravity-cli/conversation_summaries.db", "SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?"
	}
	all = slices.Clone(list)
	for i := 0; i < len(all); i++ {
		var begun []string
		if f.id == "antigravity" {
			begun = (&antigravityRecords{root: f.root}).list(all[i], "subagents")
		}
		for _, name := range f.files(file) {
			err := f.query(ctx, name, func(child string) { begun = append(begun, child) }, query, all[i])
			// Another version can keep this elsewhere. Trying again would not help.
			if err != nil && !strings.Contains(err.Error(), "no such ") {
				failed = errors.Join(failed, err)
			}
		}
		for _, child := range begun {
			if uuid.MatchString(child) && !slices.Contains(all, child) {
				all = append(all, child)
			}
		}
	}
	return all, failed
}

// files finds regular files. The app can write in its folder, and GateRook has more rights than
// the app, so it follows no link from there. SQLite follows none beside a database either.
func (f appFolder) files(pattern string) []string {
	names, _ := fs.Glob(f.root.FS(), pattern)
	return slices.DeleteFunc(names, func(name string) bool {
		st, err := f.root.Lstat(name)
		return err != nil || !st.Mode().IsRegular()
	})
}

func (f appFolder) dropNotes(list []string) (failed error) {
	for _, pattern := range recorded[f.id].notes {
		for _, name := range f.files(pattern) {
			text, err := f.root.ReadFile(name)
			if slices.ContainsFunc(list, func(id string) bool { return bytes.Contains(text, []byte(id)) }) {
				err = f.root.Remove(name)
			}
			if !errors.Is(err, fs.ErrNotExist) {
				failed = errors.Join(failed, err)
			}
		}
	}
	return failed
}

// carries tells whether a name has the identifier as a word of its own. A longer word that only
// contains it stands for something else.
func carries(name, id string) bool {
	letter := func(i int) bool {
		return i >= 0 && i < len(name) && (name[i] >= '0' && name[i] <= '9' || name[i]|0x20 >= 'a' && name[i]|0x20 <= 'z')
	}
	i := strings.Index(name, id)
	return i >= 0 && !letter(i-1) && !letter(i+len(id))
}

// named finds the files and folders of the conversations. One that has begun others leads to
// them, so what belongs to it comes last.
func (f appFolder) named(ctx context.Context, list []string) (names []string, failed error) {
	found := make([][]string, len(list))
	fs.WalkDir(f.root.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			// The app can delete files at the same time.
			if !errors.Is(err, fs.ErrNotExist) {
				failed = errors.Join(failed, err)
			}
			return nil
		}
		i := slices.IndexFunc(list, func(id string) bool { return carries(entry.Name(), id) })
		if i < 0 {
			return nil
		}
		found[i] = append(found[i], name)
		if entry.IsDir() {
			return fs.SkipDir
		}
		return nil
	})
	if f.id == "cursor" {
		for _, session := range list {
			turns, err := f.cursorTurns(ctx, session)
			names, failed = append(names, turns...), errors.Join(failed, err)
		}
	}
	for _, own := range slices.Backward(found) {
		names = append(names, own...)
	}
	return names, failed
}

// cursorWork begins the path of the folder that each turn of Cursor starts in. Cursor keeps the
// long results and the subagents of a turn under a name that it makes from this path.
const cursorWork = "/private/tmp/gr-acp-"

func cursorProject(work string) string {
	return ".cursor/projects/" + strings.ReplaceAll(work[1:], "/", "-")
}

// cursorTurns finds what Cursor keeps for the turns of a session. The state of the session has
// the folder of each turn as an address with its length in front. An address that somebody only
// wrote into the conversation has no length there.
func (f appFolder) cursorTurns(ctx context.Context, session string) (names []string, failed error) {
	const scheme = "file://"
	for _, file := range f.files(".cursor/acp-sessions/" + session + "/store.db") {
		failed = f.query(ctx, file, func(state string) {
			for at := strings.Index(state, scheme+cursorWork); at >= 0; at = strings.Index(state, scheme+cursorWork) {
				length := 0
				if at > 0 {
					length = int(state[at-1])
				}
				state = state[at:]
				number := len(scheme + cursorWork)
				if length > number && length <= len(state) && strings.Trim(state[number:length], "0123456789") == "" {
					work := state[len(scheme):length]
					hash := md5.Sum([]byte(work))
					names = append(names, cursorProject(work), ".cursor/chats/"+hex.EncodeToString(hash[:]))
				}
				state = state[number:]
			}
		}, "SELECT data FROM blobs")
	}
	slices.Sort(names)
	return slices.Compact(names), failed
}

// dropRows deletes the rows about the conversations. The text of a deleted row stays readable
// in the database and in its journal, so the database is written anew afterwards.
func (f appFolder) dropRows(ctx context.Context, list []string) (failed error) {
	ids := make([]any, len(list))
	for i, id := range list {
		ids[i] = id
	}
	places := "?" + strings.Repeat(", ?", len(list)-1)
	for _, name := range f.files(recorded[f.id].databases) {
		db, err := f.open(ctx, name)
		if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		var steps []string
		step := func(statement string) { steps = append(steps, statement) }
		failed = errors.Join(failed, values(ctx, db, step, `SELECT printf('DELETE FROM "%w" WHERE "%w" IN (`+places+`)', t.name, c.name)
			FROM pragma_table_list t, pragma_table_info(t.name) c
			WHERE t.schema = 'main' AND t.type IN ('table', 'virtual') AND t.name NOT LIKE 'sqlite~_%' ESCAPE '~' AND c.name LIKE '%id'`))
		for _, statement := range steps {
			_, err := db.ExecContext(ctx, statement, ids...)
			failed = errors.Join(failed, err)
		}
		// A search index has the words of a deleted row until its parts are merged.
		steps = nil
		failed = errors.Join(failed, values(ctx, db, step, `SELECT printf('INSERT INTO "%w"("%w") VALUES (''optimize'')', name, name)
			FROM sqlite_schema WHERE sql LIKE 'CREATE VIRTUAL TABLE%USING fts%'`))
		for _, statement := range append(steps, "VACUUM") {
			_, err := db.ExecContext(ctx, statement)
			failed = errors.Join(failed, err)
		}
		var busy, pages, moved int
		if err := db.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &pages, &moved); err != nil || busy != 0 {
			failed = errors.Join(failed, err, unavailable)
		}
		failed = errors.Join(failed, db.Close())
	}
	return failed
}

// open opens a database that the app can use at the same time.
func (f appFolder) open(ctx context.Context, name string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", filepath.Join(f.dir, filepath.FromSlash(name)))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, "PRAGMA busy_timeout=5000"); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func (f appFolder) query(ctx context.Context, name string, take func(string), query string, args ...any) error {
	db, err := f.open(ctx, name)
	if err != nil {
		return err
	}
	defer db.Close()
	return values(ctx, db, take, query, args...)
}

// values hands over what a query finds in its only column.
func values(ctx context.Context, db *sql.DB, take func(string), query string, args ...any) error {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var value string
		if err := rows.Scan(&value); err != nil {
			return err
		}
		take(value)
	}
	return rows.Err()
}
