import { describe, expect, test } from "bun:test";
import {
	CLAWDI_MANAGED_WHATSAPP_CREDENTIAL_METADATA_KEY,
	CLAWDI_MANAGED_WHATSAPP_CREDENTIAL_SCHEMA,
	CLAWDI_MANAGED_WHATSAPP_SOCKET_METADATA_KEY,
	CLAWDI_MANAGED_WHATSAPP_SOCKET_SCHEMA,
	parseManagedWhatsAppCredentialMetadataJson,
	parseManagedWhatsAppSocketMetadataJson,
} from "./whatsapp-upstream-contract";

const socketMetadata = {
	schemaVersion: "iforge.managedWhatsAppSocket.v1",
	authCert: {
		SERIAL: 7,
		ISSUER: "iforge-test-issuer",
		PUBLIC_KEY: { type: "Buffer", data: Buffer.alloc(32, 1).toString("base64") },
	},
};

describe("managed WhatsApp credential contract", () => {
	test("names the credential and socket metadata under the iforge namespace", () => {
		expect(CLAWDI_MANAGED_WHATSAPP_CREDENTIAL_METADATA_KEY).toBe(
			"iforge.managedWhatsAppCredential",
		);
		expect(CLAWDI_MANAGED_WHATSAPP_CREDENTIAL_SCHEMA).toBe("iforge.managedWhatsAppCredential.v1");
		expect(CLAWDI_MANAGED_WHATSAPP_SOCKET_METADATA_KEY).toBe("iforge.managedWhatsAppSocket");
		expect(CLAWDI_MANAGED_WHATSAPP_SOCKET_SCHEMA).toBe("iforge.managedWhatsAppSocket.v1");
	});

	test("accepts the iforge credential metadata and refuses the retired schema id", () => {
		expect(
			parseManagedWhatsAppCredentialMetadataJson({
				schemaVersion: "iforge.managedWhatsAppCredential.v1",
				credentialId: "cred_1",
			}),
		).toEqual({ schemaVersion: "iforge.managedWhatsAppCredential.v1", credentialId: "cred_1" });
		expect(() =>
			parseManagedWhatsAppCredentialMetadataJson({
				schemaVersion: "clawdi.managedWhatsAppCredential.v1",
				credentialId: "cred_1",
			}),
		).toThrow("invalid iforge managed WhatsApp credential metadata");
	});

	test("accepts the iforge socket metadata and refuses the retired schema id", () => {
		expect(parseManagedWhatsAppSocketMetadataJson(socketMetadata).schemaVersion).toBe(
			"iforge.managedWhatsAppSocket.v1",
		);
		expect(() =>
			parseManagedWhatsAppSocketMetadataJson({
				...socketMetadata,
				schemaVersion: "clawdi.managedWhatsAppSocket.v1",
			}),
		).toThrow("invalid iforge managed WhatsApp socket metadata");
	});
});
