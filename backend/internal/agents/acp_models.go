package agents

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
)

type acpValue struct{ Value, Name string }
type acpModel struct{ ModelID, Name string }

type acpOption struct {
	ID, Category, Type, CurrentValue string
	Options                          []struct {
		acpValue
		Options []acpValue
	}
}

type acpSettings struct {
	SessionID string
	Models    struct {
		CurrentModelID  string
		AvailableModels []acpModel
	}
	ConfigOptions []acpOption
}

func (o acpOption) choices() []acpValue {
	var choices []acpValue
	for _, entry := range o.Options {
		if entry.Options != nil {
			choices = append(choices, entry.Options...)
		} else {
			choices = append(choices, entry.acpValue)
		}
	}
	return choices
}

func (o acpOption) offers(value string) bool {
	return value != "" && slices.ContainsFunc(o.choices(), func(v acpValue) bool { return v.Value == value })
}

func (o acpOption) selectable() bool {
	return o.ID != "mode" && modelID.MatchString(o.ID) && (o.Type == "" || o.Type == "select")
}

func (s acpSettings) model() acpOption {
	for _, o := range s.ConfigOptions {
		if o.selectable() && (o.Category == "model" || o.Category == "" && o.ID == "model") {
			return o
		}
	}
	return acpOption{}
}

func (s acpSettings) parameter(id string) acpOption {
	for _, o := range s.ConfigOptions {
		if o.ID == id && o.selectable() && cursorParameter(id) && (o.Category == "model_config" || o.Category == "thought_level" || o.Category == "") {
			return o
		}
	}
	return acpOption{}
}

// A thinking switch may precede the graded effort option. Only expose levels
// accepted by Run, and resolve the same option again after changing the model.
func (s acpSettings) effort() (acpOption, []string) {
	for _, o := range s.ConfigOptions {
		if !o.selectable() || o.ID == "model" || o.ID == "fast" || o.ID == "context" {
			continue
		}
		if o.Category != "thought_level" && !(cursorParameter(o.ID) && (o.Category == "" || o.Category == "model_config")) {
			continue
		}
		levels := []string{}
		for _, item := range o.choices() {
			if validEffort(item.Value) && !slices.Contains(levels, item.Value) {
				levels = append(levels, item.Value)
			}
		}
		if len(levels) > 0 {
			return o, levels
		}
	}
	return acpOption{}, nil
}

func (s acpSettings) catalog(agent string) modelCatalog {
	app := App{ID: agent}
	if opt := s.model(); opt.ID != "" {
		for _, m := range opt.choices() {
			app.addModel(m.Value, m.Name)
		}
	} else {
		for _, m := range s.Models.AvailableModels {
			app.addModel(m.ModelID, m.Name)
		}
	}
	_, app.Efforts = s.effort()
	return app.modelCatalog
}

type cursorFamily struct {
	Value, Name   string
	ConfigOptions []acpOption
}

func (s *acpSession) cursorModels(ctx context.Context) ([]cursorFamily, error) {
	var result struct{ Models []cursorFamily }
	err := s.accountCall(ctx, "cursor/list_available_models", fields{}, &result)
	return result.Models, err
}

// Retain Cursor's order and current values, plus the other speed only if the
// provider offers both. Effort is an independent override in the composer.
func cursorCatalog(families []cursorFamily) modelCatalog {
	app := App{ID: "cursor"}
	app.ModelEfforts = make(map[string][]string)
	for _, family := range families {
		if !modelID.MatchString(family.Value) || len(family.ConfigOptions) > 64 {
			continue
		}
		state := acpSettings{ConfigOptions: family.ConfigOptions}
		_, efforts := state.effort()
		var params []string
		fast, other := -1, ""
		for _, opt := range family.ConfigOptions {
			v := opt.CurrentValue
			if !cursorParameter(opt.ID) || !parameterValue.MatchString(v) || !state.parameter(opt.ID).offers(v) {
				continue
			}
			if opt.ID == "fast" && (v == "true" || v == "false") && opt.offers("true") && opt.offers("false") {
				fast, other = len(params), "fast=true"
				if v == "true" {
					other = "fast=false"
				}
			}
			params = append(params, opt.ID+"="+v)
		}
		add := func() {
			id := family.Value + "[" + strings.Join(params, ",") + "]"
			if app.addModel(id, family.Name) && len(efforts) > 0 {
				app.ModelEfforts[id] = efforts
			}
		}
		add()
		if fast >= 0 {
			params[fast] = other
			add()
		}
	}
	return app.modelCatalog
}

func (s *acpSession) catalog(ctx context.Context, scratch string) (modelCatalog, error) {
	if s.spec.id == "cursor" {
		// Even an empty session/new can change Cursor's account preferences.
		models, err := s.cursorModels(ctx)
		if err != nil {
			return modelCatalog{}, err
		}
		return cursorCatalog(models), nil
	}
	state, err := s.open(ctx, scratch, "", "")
	if err != nil {
		return modelCatalog{}, err
	}
	return state.catalog(s.spec.id), nil
}

// RefreshModels only inspects the bound profile. Account discovery can
// choose between multiple profiles, but a catalog refresh cannot switch one.
func RefreshModels(ctx context.Context, id, binding string, selected ...string) App {
	if binding == "" || !Supported(id) {
		return App{ID: id}
	}
	base := ProfileForBinding(profilePath(selected...), binding)
	p, ok := providers[id]
	if !ok {
		return InspectApp(ctx, id, base)
	}
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	dir := privateProfile(id, base)
	app, exe := p.findApp(ctx, dir)
	if exe == "" || safeACPProfile(dir) != nil {
		return app
	}
	err := p.probe(ctx, exe, dir, func(agent *acpSession, scratch string) {
		if !p.currentExecutable(ctx, exe) {
			return
		}
		app.Version = p.version
		app = p.inspectAccount(ctx, exe, dir, app)
		if !app.Ready || app.Binding != binding {
			return
		}
		agent.req.current = func() bool {
			account, err := p.account(ctx, exe, dir)
			return err == nil && sessionKey(Request{Agent: id, Profile: dir}, account) == binding
		}
		agent.refreshModels(ctx, scratch, &app)
	})
	if err != nil {
		return App{ID: id}
	}
	return app.withProfile(dir)
}

func cachedModels(binding string, now time.Time) modelCatalog {
	if settings, ok := acpOptions.Load(binding); ok {
		catalog := settings.(modelCatalog)
		age := now.Sub(time.UnixMilli(catalog.ModelsCheckedAt))
		if age >= 0 && age < time.Hour {
			return catalog
		}
	}
	return modelCatalog{}
}

// Discovery has neither a project nor a service channel. Cache only the
// displayable choices for this verified profile, never session IDs or frames.
func (s *acpSession) refreshModels(ctx context.Context, scratch string, app *App) {
	catalog, err := s.catalog(ctx, scratch)
	if errors.Is(err, accountChanged) || errors.Is(err, acpLogin) || err == nil && (s.req.current == nil || !s.req.current()) {
		acpOptions.Delete(app.Binding)
		app.modelCatalog = modelCatalog{}
		app.Ready = false
		app.Reason = identityUnavailable.Error()
		return
	}
	if err == nil {
		if len(catalog.Models) != 0 {
			catalog.ModelsCheckedAt = time.Now().UnixMilli()
		}
		app.modelCatalog = catalog
		acpOptions.Store(app.Binding, catalog)
	}
}
