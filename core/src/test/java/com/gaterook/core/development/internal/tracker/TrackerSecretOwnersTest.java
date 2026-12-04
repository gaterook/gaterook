package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.internal.persistence.SecretOwnerKind;
import org.junit.jupiter.api.Test;

class TrackerSecretOwnersTest {

  @Test
  void theTrackerOwnerKindIsStoredAsTracker() {
    SecretOwnerKind.Converter converter = new SecretOwnerKind.Converter();
    assertThat(converter.convertToDatabaseColumn(SecretOwnerKind.TRACKER)).isEqualTo("tracker");
    assertThat(converter.convertToEntityAttribute("tracker")).isEqualTo(SecretOwnerKind.TRACKER);
    assertThat(SecretOwner.Kind.valueOf("TRACKER")).isNotNull();
  }
}
