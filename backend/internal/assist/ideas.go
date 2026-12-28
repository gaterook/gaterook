package assist

// What Assist looks for. The order is that of Settings.
const (
	Broken     = "broken"
	Slow       = "slow"
	Unfinished = "unfinished"
	Coming     = "coming"
	Better     = "better"
)

// Kinds lists all of them.
func Kinds() []string { return []string{Broken, Slow, Unfinished, Coming, Better} }
