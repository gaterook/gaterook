package agents

import (
	"context"
	"slices"
)

func (s *acpSession) setOption(ctx context.Context, id, value string) (acpSettings, error) {
	var changed acpSettings
	err := s.call(ctx, "session/set_config_option", fields{"sessionId": s.id, "configId": id, "value": value}, &changed)
	if err != nil {
		return acpSettings{}, err
	}
	if changed.SessionID != "" && changed.SessionID != s.id {
		return acpSettings{}, protocolError
	}
	for _, opt := range changed.ConfigOptions {
		if opt.ID == id && opt.CurrentValue == value {
			return changed, nil
		}
	}
	return acpSettings{}, protocolError
}

func (s *acpSession) setLegacyModel(ctx context.Context, state acpSettings, model string) error {
	if !slices.ContainsFunc(state.Models.AvailableModels, func(m acpModel) bool { return m.ModelID == model }) {
		return invalid
	}
	if model == state.Models.CurrentModelID {
		return nil
	}
	var result any
	return s.call(ctx, "session/set_model", fields{"sessionId": s.id, "modelId": model}, &result)
}

// Validate the entire requested configuration before switching families.
// A Cursor family change replaces the session's parameter and effort choices.
func (s *acpSession) cursorTarget(ctx context.Context, family string, params []cursorSetting, state acpSettings) error {
	if state.model().CurrentValue != family {
		models, err := s.cursorModels(ctx)
		if err != nil {
			return err
		}
		i := slices.IndexFunc(models, func(m cursorFamily) bool { return m.Value == family })
		if i < 0 {
			return invalid
		}
		state = acpSettings{ConfigOptions: models[i].ConfigOptions}
	}
	for _, param := range params {
		if !state.parameter(param.id).offers(param.value) {
			return invalid
		}
	}
	if _, levels := state.effort(); s.req.Effort != "" && !slices.Contains(levels, s.req.Effort) {
		return invalid
	}
	return nil
}

func (s *acpSession) configure(ctx context.Context, state acpSettings) (err error) {
	model, effort := s.req.Model, s.req.Effort
	if s.req.Quick {
		model, err = state.catalog(s.spec.id).quickModel(s.spec.id, model)
		if err != nil {
			return err
		}
		defer func() {
			if err != nil && err != accountChanged && err != acpLogin {
				err = ErrNoSmallModel
			}
		}()
	} else if model == "" && effort == "" {
		return nil
	}
	if model != "" && !validModel(s.spec.id, model) || effort != "" && !validEffort(effort) {
		return invalid
	}
	// Cursor persists each successful change. Undo confirmed changes in
	// reverse order if a later setting fails while the same account is active.
	var restore []cursorSetting
	defer func() {
		if err != nil && err != accountChanged && err != acpLogin && len(restore) > 0 && ctx.Err() == nil && s.req.current != nil && s.req.current() {
			for _, opt := range slices.Backward(restore) {
				if _, e := s.setOption(ctx, opt.id, opt.value); e != nil {
					break
				}
			}
		}
	}()
	apply := func(opt acpOption, value string) error {
		if !opt.offers(value) {
			return invalid
		}
		if opt.CurrentValue == value {
			return nil
		}
		next, err := s.setOption(ctx, opt.ID, value)
		if err != nil {
			return err
		}
		if s.spec.id == "cursor" && opt.offers(opt.CurrentValue) {
			restore = append(restore, cursorSetting{opt.ID, opt.CurrentValue})
		}
		state = next
		return nil
	}

	opt := state.model()
	if model != "" && opt.ID == "" {
		if err := s.setLegacyModel(ctx, state, model); err != nil {
			return err
		}
	} else if model != "" {
		var params []cursorSetting
		if s.spec.id == "cursor" && !opt.offers(model) {
			family, settings, ok := cursorVariant(model)
			if !ok || !opt.offers(family) {
				return invalid
			}
			if err := s.cursorTarget(ctx, family, settings, state); err != nil {
				return err
			}
			model, params = family, settings
		}
		if err := apply(opt, model); err != nil {
			return err
		}
		for _, param := range params {
			if level, _ := state.effort(); effort != "" && param.id == level.ID {
				continue
			}
			if err := apply(state.parameter(param.id), param.value); err != nil {
				return err
			}
		}
	}
	level, levels := state.effort()
	if s.req.Quick {
		// The model is what counts. Without the level it only thinks longer.
		if err := apply(level, light(levels)); err == accountChanged || err == acpLogin {
			return err
		}
		return nil
	}
	if effort != "" {
		return apply(level, effort)
	}
	return nil
}
