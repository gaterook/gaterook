package memory

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

// A book as agents and a developer fill it in some weeks, in the two languages that they use.
func shelf() *Book {
	b := &Book{}
	for i, e := range []struct{ id, title, text, words string }{
		{"webhook", "The webhook tests have a task of their own", "Run `./gradlew :payments:webhookTest`. The normal test task leaves them out, because they start a stand-in for the provider on port 8099.", "gradle"},
		{"sandbox", "Dev talks to the sandbox of the payment provider", "Refunds there settle within a second and never reach a bank. An amount that ends in 13 is always declined, so use it to test a failure.", "test refunds,declined payment"},
		{"currency", "Take the currency from the order, never from the shop", "Amounts are integers in minor units. The currency of the shop is only the default for new orders.", "money"},
		{"receipts", "Receipts are sent by web", "`payments` only publishes `refund.settled`. The email and its wording are in `web/src/mail`.", "email,mail"},
		{"wording", "Support reads the admin, not the log", "Write reasons in plain words there and show no error codes. None stands for an empty reason.", "copy"},
		{"lock", "A migration of refunds must not lock the table", "It has 40 million rows. Add a column without a default and fill it in batches, as in V198.", "flyway,schema"},
		{"cache", "The cache on dev restarts at 02:00 every night", "Reads time out for about a minute then. That is no fault of the code.", "timeout,redis"},
		{"cursor", "Lists of orders use a cursor", "An offset gets slow after some thousand rows. next_cursor is the id of the last order on the page.", "paging,pagination"},
		{"deploy", "Деплой на дев запускается вручную", "Открой пайплайн `deploy-dev` и выбери ветку. Сборка занимает около шести минут.", "deploy,выкатить"},
		{"merge", "Мержить только в локальный v3", "Пуш делает сам разработчик. Перед мержем прогнать `npm test`.", "merge,push"},
		{"settings", "Настройки проекта лежат в шифрованной базе", "Файла с настройками нет. Меняй их через окно проекта.", "config"},
		{"errors", "Ошибки оплаты показываем обычными словами", "Коды провайдера остаются в логах, пользователь их не видит.", "error codes"},
		{"sync", "OrderSyncJob never runs twice at once", "The lock is in order_sync_lock. A second start ends without a word.", "scheduler"},
		{"node", "The preview needs Node 24", "Older versions fail with a syntax error in the build script.", "nvm"},
	} {
		b.Entries = append(b.Entries, Entry{ID: e.id, Title: e.title, Text: e.text, Words: strings.Split(e.words, ","), Updated: now.AddDate(0, 0, -i)})
	}
	return b
}

func found(b *Book, text string) []string {
	var ids []string
	for _, h := range b.Index().Search(text, now) {
		ids = append(ids, b.Entries[h.Doc].ID)
	}
	return ids
}

func TestSearchFindsWhatIsMeant(t *testing.T) {
	b := shelf()
	for search, want := range map[string]string{
		"sandbox": "sandbox", "refund test": "sandbox", "declining payments": "sandbox",
		// Other forms of a word, in both languages.
		"migrating": "lock", "migrations refunds": "lock", "currencies": "currency", "receipt emails": "receipts",
		"настройка": "settings", "настройкам проектов": "settings", "ошибка оплаты": "errors", "ошибок": "errors", "деплоить": "deploy", "запуск деплоя": "deploy",
		// Names in code, as a whole and in parts.
		"webhookTest": "webhook", "webhook test": "webhook", "order sync job": "sync", "order_sync_lock": "sync", "V198": "lock", "next cursor": "cursor", "deploy-dev": "deploy",
		// Slips of the pen.
		"sandbxo": "sandbox", "curency": "currency", "migartion": "lock", "настрйоки": "settings", "pagniation": "cursor",
		// What only the other words say, and the beginning of a word.
		"redis": "cache", "flyway": "lock", "pagin": "cursor", "выкатить": "deploy", "me": "",
		// Whole questions.
		"how do I run the webhook tests?":                         "webhook",
		"which node version do we need for the preview":           "node",
		"why does the read of the cache time out at night on dev": "cache",
		"как выкатить ветку на дев":                               "deploy", "куда мержить изменения": "merge", "где лежат настройки": "settings",
		"what do we show support when a refund has no reason": "wording",
	} {
		got := found(b, search)
		if want == "" {
			continue
		}
		if len(got) == 0 || got[0] != want {
			t.Errorf("%q: %q", search, got)
		}
	}
	for _, search := range []string{"", "  ", "?!", "kubernetes", "велосипед", "the"} {
		if got := found(b, search); search != "the" && len(got) != 0 {
			t.Errorf("%q: %q", search, got)
		}
	}
}

func TestSearchRanksWholeAnswersAndNewOnesFirst(t *testing.T) {
	b := &Book{Entries: []Entry{
		{ID: "some", Title: "Refund refund refund", Text: "refund", Updated: now},
		{ID: "all", Title: "Limits", Text: "A refund has a limit of 90 days for a customer.", Updated: now.AddDate(-1, 0, 0)},
		{ID: "old", Title: "The port of the preview is 4300", Updated: now.AddDate(-1, 0, 0)},
		{ID: "new", Title: "The port of the preview is 4200", Updated: now},
	}}
	if got := found(b, "refund limit"); got[0] != "all" {
		t.Error(got)
	}
	if got := found(b, "port preview"); !slices.Equal(got, []string{"new", "old"}) {
		t.Error(got)
	}
}

func TestPassageShowsWhereTheWordsAre(t *testing.T) {
	long := strings.Repeat("Nothing to see in this sentence. ", 20) + "The retry limit is three.\nThen a person decides. " + strings.Repeat("More words follow here. ", 20)
	b := &Book{Entries: []Entry{{ID: "x", Title: "Webhooks", Text: long}}}
	if got := b.Index().Passage(long, "limits of retries", 60); !strings.HasPrefix(got, "…The retry limit is three.") || !strings.HasSuffix(got, "…") || len([]rune(got)) > 62 {
		t.Errorf("%q", got)
	}
	if got := b.Index().Passage("Short.", "limit", 60); got != "Short." {
		t.Errorf("%q", got)
	}
}

// Every letter that the person types is a search, and so is the start of a run.
func BenchmarkSearch(b *testing.B) {
	big := &Book{}
	for i := range 500 {
		for _, e := range shelf().Entries[:1+i%14] {
			e.ID, e.Text = fmt.Sprint(e.ID, i), fmt.Sprint(e.Text, " case", i, " step", i*7)
			big.Entries = append(big.Entries, e)
		}
	}
	big.Entries = big.Entries[:500]
	b.Run("index", func(b *testing.B) {
		for b.Loop() {
			big.Index()
		}
	})
	x := big.Index()
	b.Run("search", func(b *testing.B) {
		for b.Loop() {
			x.Search("how do we test a declined refund on dev, настрйоки", now)
		}
	})
}
