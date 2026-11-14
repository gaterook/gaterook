package com.gaterook.core.connections;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.SecretUnavailableException;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * A value a store holds for a text field is held to what a typed one is held to ({@link ConnectionTexts#check}): the
 * save saw only a stand-in for it, and the store holds whatever someone wrote there.
 */
class ConnectionTextsTest {

  private static final JsonNode SCHEMA = JsonMapper.builder().build().readTree("""
      {"type":"object","properties":{
        "credentials":{"type":"object","properties":{
          "user":{"type":"string","maxLength":16},
          "accessKeyId":{"type":"string","pattern":"^AKIA[A-Z0-9]{16}$","x-not-secret":true},
          "password":{"type":"string","writeOnly":true}}},
        "database":{"type":"string","pattern":"^[A-Za-z0-9_$.-]{1,63}$"},
        "caCertificate":{"type":"string","maxLength":20000},
        "note":{"type":"string"}},
       "oneOf":[{"properties":{"region":{"type":"string","pattern":"^[a-z]{2}-[a-z]+-[0-9]$"}}},
         {"properties":{"region":{"type":"string","pattern":"^local$"}}}]}""");

  @Test
  void aValueThatFitsItsFieldIsTaken() {
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/credentials/user", "app_reader")).doesNotThrowAnyException();
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/database", "orders")).doesNotThrowAnyException();
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/note", "any text at all")).doesNotThrowAnyException();
  }

  @Test
  void aValueOutsideTheFieldsPatternOrLengthIsRefusedWithoutBeingShown() {
    assertThatThrownBy(() -> ConnectionTexts.check(SCHEMA, "/database", "orders?mode=other"))
        .isInstanceOf(SecretUnavailableException.class).hasMessageContaining("/database")
        .hasMessageNotContaining("orders");
    assertThatThrownBy(() -> ConnectionTexts.check(SCHEMA, "/credentials/user", "a-user-name-longer-than-its-field"))
        .isInstanceOf(SecretUnavailableException.class).hasMessageContaining("/credentials/user")
        .hasMessageNotContaining("a-user-name");
  }

  @Test
  void aValueNeedsToFitOneOfTheBranchesThatHaveTheField() {
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/region", "eu-central-1")).doesNotThrowAnyException();
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/region", "local")).doesNotThrowAnyException();
    assertThatThrownBy(() -> ConnectionTexts.check(SCHEMA, "/region", "elsewhere"))
        .isInstanceOf(SecretUnavailableException.class);
  }

  @Test
  void aValueThatLooksLikeACredentialIsNotHandedToATextField() {
    // A reference without its key names the whole secret: the field would get the password too, unmasked.
    assertThatThrownBy(() -> ConnectionTexts.check(SCHEMA, "/note",
        "{\"username\":\"app\",\"password\":\"store-text-test-value-1\"}"))
        .isInstanceOf(SecretUnavailableException.class).hasMessageContaining("looks like a credential")
        .hasMessageNotContaining("store-text-test-value-1");
    assertThatThrownBy(() -> ConnectionTexts.check(SCHEMA, "/note",
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----"))
        .isInstanceOf(SecretUnavailableException.class).hasMessageContaining("looks like a credential");
  }

  @Test
  void aCertificateAndAPublicIdentifierAreNoCredentials() {
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/caCertificate",
        "-----BEGIN CERTIFICATE-----\nMIIBkTCB+wIJAKHBfpegPjMCMA0GCSqGSIb3DQEBCwUAMBExDzANBgNVBAMMBnRl\n"
            + "-----END CERTIFICATE-----")).doesNotThrowAnyException();
    assertThatCode(() -> ConnectionTexts.check(SCHEMA, "/credentials/accessKeyId", "AKIAIOSFODNN7EXAMPLE"))
        .doesNotThrowAnyException();
  }
}
