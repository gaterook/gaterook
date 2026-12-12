package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.platform.SettingStore;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class RunModePreferenceTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  @Test
  void editIsTheModeUntilThePersonChoosesOne() {
    SettingStore store = mock(SettingStore.class);
    when(store.find(RunModePreference.KEY)).thenReturn(Optional.empty());

    assertThat(new RunModePreference(store).get()).isEqualTo(Mode.EDIT);
    assertThat(new RunModePreference(null).get()).isEqualTo(Mode.EDIT);
    new RunModePreference(null).remember(Mode.BYPASS);
  }

  @Test
  void theLastChoiceReplacesThePreviousOneAndAStoredModeThatIsNotOneIsEdit() {
    SettingStore store = mock(SettingStore.class);
    AtomicReference<JsonNode> saved = new AtomicReference<>();
    when(store.find(RunModePreference.KEY)).thenAnswer(invocation -> saved.get() == null ? Optional.empty()
        : Optional.of(new SettingStore.Setting(RunModePreference.KEY, saved.get(), 1, Instant.EPOCH)));
    when(store.put(eq(RunModePreference.KEY), any(), isNull())).thenAnswer(invocation -> {
      saved.set(invocation.getArgument(1));
      return new SettingStore.Setting(RunModePreference.KEY, saved.get(), 1, Instant.EPOCH);
    });
    RunModePreference preference = new RunModePreference(store);

    preference.remember(Mode.BYPASS);
    assertThat(preference.get()).isEqualTo(Mode.BYPASS);
    assertThat(saved.get().path("mode").asString()).isEqualTo("bypass");
    preference.remember(Mode.BYPASS);
    verify(store, times(1)).put(eq(RunModePreference.KEY), any(), isNull());

    preference.remember(Mode.ASK);
    assertThat(preference.get()).isEqualTo(Mode.ASK);
    saved.set(JSON.readTree("{\"mode\":\"plan\"}"));
    assertThat(preference.get()).isEqualTo(Mode.EDIT);
  }
}
