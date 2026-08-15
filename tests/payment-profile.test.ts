import { describe, expect, it } from "vitest";
import { aiFlowContext } from "../apps/api/src/ai-service.js";
import { DEFAULT_COSTURA_FLOW } from "../apps/api/src/default-flow.js";
import {
  isValidClabe,
  mergePaymentEditorInput,
  paymentEditorView,
  paymentTemplateValidationErrors,
  renderPaymentTemplate,
} from "../apps/api/src/payment-profile.js";

const PAYMENT = {
  bank: "Banco de prueba",
  holder: "Titular de prueba",
  clabe: "032180000118359719",
  destinationLast4: "9719",
};

describe("versioned payment profiles", () => {
  it("validates the Mexican CLABE checksum", () => {
    expect(isValidClabe(PAYMENT.clabe)).toBe(true);
    expect(isValidClabe(`${PAYMENT.clabe.slice(0, -1)}8`)).toBe(false);
    expect(isValidClabe("1234")).toBe(false);
  });

  it("renders only supported payment placeholders and fails closed", () => {
    expect(
      renderPaymentTemplate(
        "Banco: {{BANK}}\nTitular: {{HOLDER}}\nCLABE: {{CLABE}} · {{DESTINATION_LAST4}}",
        PAYMENT,
      ),
    ).toBe(
      "Banco: Banco de prueba\nTitular: Titular de prueba\nCLABE: 032180000118359719 · 9719",
    );
    expect(() => renderPaymentTemplate("{{TOKEN}}", PAYMENT)).toThrow(
      "Unsupported payment placeholder",
    );
    expect(() => renderPaymentTemplate("{{clabe}}", PAYMENT)).toThrow(
      "Unsupported payment placeholder",
    );
    expect(() =>
      renderPaymentTemplate("{{CLABE}}", { ...PAYMENT, clabe: "" }),
    ).toThrow("Missing payment field");
  });

  it("rejects incomplete templates and raw CLABEs", () => {
    expect(paymentTemplateValidationErrors("Banco: {{BANK}}", true)).toContain(
      "El mensaje bancario debe incluir {{HOLDER}}",
    );
    expect(
      paymentTemplateValidationErrors(`CLABE: ${PAYMENT.clabe}`, false),
    ).toContain("La CLABE debe insertarse con {{CLABE}}, no escribirse dentro del mensaje");
    expect(
      paymentTemplateValidationErrors("{{BANK}} {{HOLDER}} {{CLABE}}", true),
    ).toEqual([]);
  });

  it("never returns the stored CLABE to the editor", () => {
    expect(paymentEditorView(PAYMENT)).toEqual({
      bank: PAYMENT.bank,
      holder: PAYMENT.holder,
      clabe: "",
      destinationLast4: "9719",
      clabeConfigured: true,
    });
  });

  it("does not expose payment data to either OpenAI role", () => {
    const flow = structuredClone(DEFAULT_COSTURA_FLOW);
    flow.payment = PAYMENT;
    const context = aiFlowContext(flow);
    expect(JSON.stringify(context)).not.toContain(PAYMENT.clabe);
    expect(context).toEqual({ product: flow.product, ai: flow.ai });
  });

  it("supports explicit keep, replacement and clear operations", () => {
    const kept = mergePaymentEditorInput(
      { bank: "Banco editado", holder: PAYMENT.holder, clabe: "", clabeConfigured: true },
      PAYMENT,
    );
    expect(kept.clabe).toBe(PAYMENT.clabe);

    const replacement = validClabe("01218000123456789");
    expect(
      mergePaymentEditorInput(
        { bank: PAYMENT.bank, holder: PAYMENT.holder, clabe: replacement, clabeConfigured: true },
        PAYMENT,
      ).clabe,
    ).toBe(replacement);

    expect(
      mergePaymentEditorInput(
        { bank: PAYMENT.bank, holder: PAYMENT.holder, clabe: "", clabeConfigured: false },
        PAYMENT,
      ),
    ).toEqual({
      bank: PAYMENT.bank,
      holder: PAYMENT.holder,
      clabe: "",
      destinationLast4: "",
    });
  });
});

function validClabe(prefix: string): string {
  if (!/^\d{17}$/.test(prefix)) throw new Error("CLABE prefix must contain 17 digits");
  const weights = [3, 7, 1] as const;
  const sum = prefix
    .split("")
    .reduce((total, digit, index) => total + (Number(digit) * weights[index % 3]!) % 10, 0);
  return `${prefix}${(10 - (sum % 10)) % 10}`;
}
