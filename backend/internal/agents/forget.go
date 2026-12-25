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
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

// An app records every conversation in the folder that GateRook has for it. Most of these files
// carry the identifier of the conversation in their name. The others are here. The app keeps
// them for all conversations together.
var recorded = map[string]struct {
	// Where every conversation has a file or folder with its name.
	names []string
	// Databases with rows about every conversation.
	databases string
	// Files that name a conversation only inside: notes and logs of a process that served it
	// alone, and lists of all conversations, which the app makes again from what is left.
	notes []string
}{
	"codex":   {names: []string{"sessions/*/*/*/*", "archived_sessions/*"}, databases: "*.sqlite"},
	claudeID:  {names: []string{"projects/*", "session-*"}, notes: []string{"sessions/*.json"}},
	"cursor":  {names: []string{".cursor/acp-sessions/*"}},
	"copilot": {names: []string{".copilot/session-state/*"}, databases: ".copilot/*.db", notes: []string{".copilot/logs/*.log"}},
	"antigravity": {names: []string{".gemini/antigravity-cli/brain/*", ".gemini/antigravity-cli/conversations/*"},
		databases: ".gemini/antigravity-cli/*.db", notes: []string{".gemini/antigravity-cli/log/*.log",
			".gemini/antigravity-cli/jetbox_summaries_proto.pb*", ".gemini/antigravity-cli/cache/*.json*"}},
}

// inUse has a lock for each folder. The processes of an app share it, and a deletion of what
// they use together needs it alone. Claude Code has nothing of that kind and takes no part.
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
	// In a strict folder it is an error if a database is missing or cannot be read. Otherwise
	// that says nothing.
	strict bool
}

// openFolder opens the folder that GateRook has for an app. Before the first use there is none.
func openFolder(id, profile string) (f appFolder, err error) {
	f = appFolder{id: id, dir: privateProfile(id, profile)}
	real, err := filepath.EvalSymlinks(f.dir)
	if os.IsNotExist(err) {
		return f, err
	}
	if err == nil && real == f.dir {
		if f.root, err = os.OpenRoot(f.dir); err == nil {
			return f, nil
		}
	}
	return f, unavailable
}

const sessionName = `[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`

// recordName is a session, or what belongs to one of Cursor: the folder of a turn, by its name
// and by the hash of its path. Nothing else is ever looked for.
var recordName = regexp.MustCompile(`^(?:` + sessionName + `|gr-acp-[0-9]+|[0-9a-f]{32})$`)

// sessionFile finds the session at the end of a file name. In front there can be the path of a
// folder, which can have an identifier of its own.
var sessionFile = regexp.MustCompile(`(?:^|[^0-9A-Za-z])(` + sessionName + `)(?:\..*)?$`)

// recordsOf returns the names of the sessions without the account that stands before them.
func recordsOf(sessions []string) (names []string) {
	for _, session := range sessions {
		if name := session[strings.LastIndexByte(session, ':')+1:]; recordName.MatchString(name) {
			names = append(names, name)
		}
	}
	return names
}

// Records are the conversations in one folder of an app. Those of subagents count where the app
// keeps them in the same way.
type Records struct {
	Agent, Binding string
	profile        string
	names          []string
}

// AllRecords lists what is in the folders of all apps now. It reads only the names of files, so
// a caller can wait for it.
func AllRecords(base string) (all []Records) {
	for id, places := range recorded {
		for _, binding := range []string{"", localBinding, extraBinding} {
			r := Records{Agent: id, Binding: binding, profile: ProfileForBinding(base, binding)}
			f, err := openFolder(id, r.profile)
			if os.IsNotExist(err) {
				continue
			}
			if err == nil {
				for _, pattern := range places.names {
					files, _ := fs.Glob(f.root.FS(), pattern)
					for _, file := range files {
						if found := sessionFile.FindStringSubmatch(filepath.Base(file)); found != nil && !slices.Contains(r.names, found[1]) {
							r.names = append(r.names, found[1])
						}
					}
				}
				f.root.Close()
			}
			all = append(all, r)
		}
	}
	return all
}

// Except returns the names of those that are none of the sessions and belong to none of them.
// It fails if it cannot find out what belongs to a session.
func (r Records) Except(ctx context.Context, sessions []string) ([]string, error) {
	f, err := openFolder(r.Agent, r.profile)
	if err != nil {
		return nil, err
	}
	defer f.root.Close()
	own := slices.DeleteFunc(recordsOf(sessions), func(name string) bool { return !slices.Contains(r.names, name) })
	// What belongs to a session of Cursor is not listed here. It goes only with that session.
	if r.Agent != "cursor" {
		f.strict = true
		if own, err = f.related(ctx, own); err != nil {
			return nil, err
		}
	}
	return slices.DeleteFunc(slices.Clone(r.names), func(name string) bool { return slices.Contains(own, name) }), nil
}

// Forget deletes what an app has recorded of these sessions and of the subagents that worked in
// them. The app does not have to be installed or signed in any more. What is gone already is no
// error, so an interrupted deletion can be repeated.
//
// Only the records of a session tell what else belongs to it. So before anything is deleted,
// found gets the names of that, and a repetition has to give them along with the sessions.
//
// The files of the sessions go at once. What the app keeps about all conversations together goes
// when none of its processes is in the folder, because each of them uses it, and writes down
// again what it remembers. Forget waits for that.
func Forget(ctx context.Context, id, profile string, sessions []string, found func(names []string) error) error {
	names := recordsOf(sessions)
	if len(names) == 0 || !Supported(id) || ctx.Err() != nil {
		return ctx.Err()
	}
	f, err := openFolder(id, profile)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.root.Close()
	known := len(names)
	if names, err = f.related(ctx, names); err != nil {
		return err
	}
	if len(names) > known {
		if err := found(names[known:]); err != nil {
			return err
		}
	}
	if id == "codex" {
		f.askCodex(ctx, names)
	}
	lock := folderLock(f.dir)
	for waited := false; !lock.TryLock(); waited = true {
		if !waited {
			f.dropFiles(names)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	defer lock.Unlock()
	return errors.Join(f.dropFiles(names), f.dropNotes(names), f.dropRows(ctx, names))
}

// related adds what belongs to the sessions: the conversations of their subagents, and for
// Cursor the folders of their turns.
func (f appFolder) related(ctx context.Context, names []string) (all []string, err error) {
	all = slices.Clone(names)
	add := func(name string) {
		if recordName.MatchString(name) && !slices.Contains(all, name) {
			all = append(all, name)
		}
	}
	for i := 0; i < len(all) && err == nil; i++ {
		switch name := all[i]; f.id {
		case "codex":
			err = f.query(ctx, "state_*.sqlite", add, "SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?", name)
		case "antigravity":
			for _, child := range (&antigravityRecords{root: f.root}).list(name, "subagents") {
				add(child)
			}
			err = f.query(ctx, ".gemini/antigravity-cli/conversation_summaries.db", add,
				"SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?", name)
		case "cursor":
			err = f.query(ctx, ".cursor/acp-sessions/"+name+"/store.db", func(state string) { cursorTurns(state, add) }, "SELECT data FROM blobs")
		}
	}
	return all, err
}

// cursorWork begins the path of the folder that each turn of Cursor starts in. Cursor keeps the
// long results and the subagents of a turn under names that it makes from this path.
const cursorWork = "/private/tmp/gr-acp-"

func cursorProject(work string) string {
	return ".cursor/projects/" + strings.ReplaceAll(work[1:], "/", "-")
}

// cursorTurns finds the turns in the state of a session. It has the folder of each one as an
// address with its length in front. An address that somebody only wrote into the conversation
// has no length there.
func cursorTurns(state string, add func(name string)) {
	const scheme, begin = "file://", "file://" + cursorWork
	for at := strings.Index(state, begin); at >= 0; at = strings.Index(state, begin) {
		length := 0
		if at > 0 {
			length = int(state[at-1])
		}
		state = state[at:]
		if length > len(begin) && length <= len(state) && strings.Trim(state[len(begin):length], "0123456789") == "" {
			work := state[len(scheme):length]
			hash := md5.Sum([]byte(work))
			add(filepath.Base(work))
			add(hex.EncodeToString(hash[:]))
		}
		state = state[len(begin):]
	}
}

// askCodex lets a signed-in Codex delete the threads itself, because a later version may keep
// more of them than GateRook knows. What it leaves goes afterwards in any case.
func (f appFolder) askCodex(ctx context.Context, names []string) error {
	threads := slices.DeleteFunc(slices.Clone(names), func(name string) bool { return len(f.files("sessions/*/*/*/*-"+name+".*")) == 0 })
	if len(threads) == 0 {
		return nil
	}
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
	for _, thread := range threads {
		var answer json.RawMessage
		err = errors.Join(err, p.call("thread/delete", fields{"threadId": thread}, &answer))
	}
	return err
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

// carries tells whether the name of a file has the given one as a word of its own. A longer word
// that only contains it stands for something else.
func carries(file, name string) bool {
	letter := func(i int) bool {
		return i >= 0 && i < len(file) && (file[i] >= '0' && file[i] <= '9' || file[i]|0x20 >= 'a' && file[i]|0x20 <= 'z')
	}
	i := strings.Index(file, name)
	return i >= 0 && !letter(i-1) && !letter(i+len(name))
}

func (f appFolder) dropFiles(names []string) (failed error) {
	fs.WalkDir(f.root.FS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err == nil && slices.ContainsFunc(names, func(name string) bool { return carries(entry.Name(), name) }) {
			if err = f.root.RemoveAll(path); err == nil && entry.IsDir() {
				return fs.SkipDir
			}
		}
		// The app can delete files at the same time.
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			failed = errors.Join(failed, err)
		}
		return nil
	})
	return failed
}

func (f appFolder) dropNotes(names []string) (failed error) {
	for _, pattern := range recorded[f.id].notes {
		for _, file := range f.files(pattern) {
			text, err := f.root.ReadFile(file)
			if slices.ContainsFunc(names, func(name string) bool { return bytes.Contains(text, []byte(name)) }) {
				err = f.root.Remove(file)
			}
			failed = errors.Join(failed, err)
		}
	}
	return failed
}

// dropRows deletes the rows about the conversations. The text of a deleted row stays readable
// in the database and in its journal, so the database is written anew afterwards.
func (f appFolder) dropRows(ctx context.Context, names []string) (failed error) {
	ids := make([]any, len(names))
	for i, name := range names {
		ids[i] = name
	}
	places := "?" + strings.Repeat(", ?", len(names)-1)
	for _, file := range f.files(recorded[f.id].databases) {
		db, err := f.open(file, "rw")
		if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		// run carries out the statements that a query puts together.
		run := func(query string, args ...any) {
			var steps []string
			failed = errors.Join(failed, each(ctx, db, func(step string) { steps = append(steps, step) }, query))
			for _, step := range steps {
				_, err := db.ExecContext(ctx, step, args...)
				failed = errors.Join(failed, err)
			}
		}
		run(`SELECT printf('DELETE FROM "%w" WHERE "%w" IN (`+places+`)', t.name, c.name) FROM pragma_table_list t, pragma_table_info(t.name) c
			WHERE t.schema = 'main' AND t.type IN ('table', 'virtual') AND t.name NOT LIKE 'sqlite~_%' ESCAPE '~' AND c.name LIKE '%id'`, ids...)
		// A search index has the words of a deleted row until its parts are merged.
		run(`SELECT printf('INSERT INTO "%w"("%w") VALUES (''optimize'')', name, name) FROM sqlite_schema WHERE sql LIKE 'CREATE VIRTUAL TABLE%USING fts%'`)
		run(`SELECT 'VACUUM'`)
		var busy, pages, moved int
		if err := db.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &pages, &moved); err != nil || busy != 0 {
			failed = errors.Join(failed, err, unavailable)
		}
		failed = errors.Join(failed, db.Close())
	}
	return failed
}

// open opens a database of the app, which chooses the names of its files and what its tables
// call. The driver would read settings in a plain path.
func (f appFolder) open(file, mode string) (*sql.DB, error) {
	address := url.URL{Scheme: "file", Path: filepath.Join(f.dir, filepath.FromSlash(file)),
		RawQuery: "mode=" + mode + "&_pragma=busy_timeout(5000)&_pragma=trusted_schema(0)"}
	db, err := sql.Open("sqlite", address.String())
	if err == nil {
		db.SetMaxOpenConns(1)
	}
	return db, err
}

// query reads one column in each database of a pattern. Unless the folder is strict, it fails only
// if another attempt can succeed. A database that is damaged or built in another way says no more
// the next time.
func (f appFolder) query(ctx context.Context, pattern string, take func(string), query string, args ...any) error {
	files := f.files(pattern)
	if f.strict && len(files) == 0 {
		return unavailable
	}
	for _, file := range files {
		db, err := f.open(file, "ro")
		if err == nil {
			err = each(ctx, db, take, query, args...)
			db.Close()
		}
		var failure *sqlite.Error
		if err != nil && (f.strict || ctx.Err() != nil || errors.As(err, &failure) && failure.Code()&0xff == sqlite3.SQLITE_BUSY) {
			return err
		}
	}
	return nil
}

// each hands over what a query finds in its only column.
func each(ctx context.Context, db *sql.DB, take func(string), query string, args ...any) error {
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
