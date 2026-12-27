package trackers

import "time"

// Row leaves of a ticket what a list shows. It has none of the texts, comments and files.
func (i Issue) Row() Issue {
	return Issue{ID: i.ID, Revision: i.Revision, Source: i.Source, Scope: i.Scope, Project: i.Project, Key: i.Key, Title: i.Title,
		Status: i.Status, Phase: i.Phase, Moved: i.Moved, Priority: i.Priority, Type: i.Type, Assignees: i.Assignees, Labels: i.Labels, Components: i.Components}
}

// Newer reports whether the ticket has changed since another reading of it.
func (i Issue) Newer(other Issue) bool { return i.changed().After(other.changed()) }

// changed reads the time in the revision, which each ticket system writes in its own way.
func (i Issue) changed() time.Time {
	for _, layout := range []string{jiraTime, time.RFC3339} {
		if at, err := time.Parse(layout, i.Revision); err == nil {
			return at
		}
	}
	return time.Time{}
}
