import type { FlowPaymentProfile } from "./types.js";

const PAYMENT_TEMPLATE_VALUES = ["BANK", "HOLDER", "CLABE", "DESTINATION_LAST4"] as const;
const REQUIRED_PAYMENT_TEMPLATE_VALUES = ["BANK", "HOLDER", "CLABE"] as const;

export function normalizeFlowPayment(
  input?: Partial<FlowPaymentProfile> | null,
): FlowPaymentProfile {
  const bank = String(input?.bank ?? "").trim();
  const holder = String(input?.holder ?? "").trim();
  const clabe = String(input?.clabe ?? "").replace(/\D/g, "");
  const suppliedLast4 = String(input?.destinationLast4 ?? "").replace(/\D/g, "");
  return {
    bank,
    holder,
    clabe,
    destinationLast4: clabe.length === 18 ? clabe.slice(-4) : suppliedLast4,
  };
}

export function legacyPaymentFromEnvironment(): FlowPaymentProfile {
  const legacyLast4 = (process.env.PAYMENT_DESTINATION_LAST4 ?? "")
    .split(",")
    .map((value) => value.replace(/\D/g, ""))
    .find((value) => value.length === 4) ?? "";
  return normalizeFlowPayment({
    bank: process.env.PAYMENT_BANK ?? "",
    holder: process.env.PAYMENT_HOLDER ?? "",
    clabe: process.env.PAYMENT_CLABE ?? "",
    destinationLast4: legacyLast4,
  });
}

export function isValidClabe(value: string): boolean {
  const clabe = value.replace(/\D/g, "");
  if (clabe.length !== 18) return false;
  const weights = [3, 7, 1] as const;
  const sum = clabe
    .slice(0, 17)
    .split("")
    .reduce((total, digit, index) => total + (Number(digit) * weights[index % 3]!) % 10, 0);
  return (10 - (sum % 10)) % 10 === Number(clabe[17]);
}

export function paymentValidationErrors(payment: FlowPaymentProfile): string[] {
  const errors: string[] = [];
  if (payment.bank && (payment.bank.length < 2 || payment.bank.length > 80)) {
    errors.push("El banco debe tener entre 2 y 80 caracteres");
  }
  if (payment.holder && (payment.holder.length < 3 || payment.holder.length > 120)) {
    errors.push("El titular debe tener entre 3 y 120 caracteres");
  }
  if (/\r|\n|[\u0000-\u001f\u007f]/.test(payment.bank + payment.holder)) {
    errors.push("Banco y titular no pueden contener saltos de línea o caracteres de control");
  }
  if (payment.clabe && !isValidClabe(payment.clabe)) {
    errors.push("La CLABE debe tener 18 dígitos y un dígito verificador válido");
  }
  if (
    payment.clabe &&
    payment.destinationLast4 !== payment.clabe.slice(-4)
  ) {
    errors.push("La terminación debe coincidir con los últimos 4 dígitos de la CLABE");
  }
  return errors;
}

export function isCompletePaymentProfile(payment: FlowPaymentProfile): boolean {
  return payment.bank.length >= 2 &&
    payment.holder.length >= 3 &&
    isValidClabe(payment.clabe) &&
    payment.destinationLast4 === payment.clabe.slice(-4);
}

export function mergePaymentEditorInput(
  input: Record<string, unknown> | undefined,
  existing?: FlowPaymentProfile,
): FlowPaymentProfile {
  const replacement = String(input?.clabe ?? "").replace(/\D/g, "");
  const keepExisting = input?.clabeConfigured !== false;
  const clabe = replacement || (keepExisting ? existing?.clabe ?? "" : "");
  return normalizeFlowPayment({
    bank: String(input?.bank ?? ""),
    holder: String(input?.holder ?? ""),
    clabe,
  });
}

export function paymentEditorView(payment: FlowPaymentProfile) {
  return {
    bank: payment.bank,
    holder: payment.holder,
    clabe: "",
    destinationLast4: payment.destinationLast4,
    clabeConfigured: Boolean(payment.clabe),
  };
}

export function renderPaymentTemplate(
  template: string,
  payment: FlowPaymentProfile,
): string {
  const values: Record<(typeof PAYMENT_TEMPLATE_VALUES)[number], string> = {
    BANK: payment.bank,
    HOLDER: payment.holder,
    CLABE: payment.clabe,
    DESTINATION_LAST4: payment.destinationLast4,
  };
  return template.replace(/{{\s*([^{}]+?)\s*}}/g, (_full, name: string) => {
    if (!PAYMENT_TEMPLATE_VALUES.includes(name as (typeof PAYMENT_TEMPLATE_VALUES)[number])) {
      throw new Error(`Unsupported payment placeholder {{${name}}}`);
    }
    const value = values[name as (typeof PAYMENT_TEMPLATE_VALUES)[number]];
    if (!value) throw new Error(`Missing payment field ${name}`);
    return value;
  });
}

export function redactPaymentTemplate(template: string): string {
  return template.replace(/{{\s*([^{}]+?)\s*}}/g, "••••");
}

export function paymentTemplateValidationErrors(
  template: string,
  requireAll: boolean,
): string[] {
  const errors: string[] = [];
  const placeholders = [...template.matchAll(/{{\s*([^{}]+?)\s*}}/g)].map(
    (match) => match[1]!,
  );
  const unsupported = placeholders.filter(
    (name) => !PAYMENT_TEMPLATE_VALUES.includes(name as (typeof PAYMENT_TEMPLATE_VALUES)[number]),
  );
  if (unsupported.length > 0) {
    errors.push(`El placeholder {{${unsupported[0]}}} no está permitido en el mensaje bancario`);
  }
  if (requireAll) {
    const missing = REQUIRED_PAYMENT_TEMPLATE_VALUES.find(
      (name) => !placeholders.includes(name),
    );
    if (missing) errors.push(`El mensaje bancario debe incluir {{${missing}}}`);
  }
  if (containsRawClabe(template)) {
    errors.push("La CLABE debe insertarse con {{CLABE}}, no escribirse dentro del mensaje");
  }
  return errors;
}

export function containsRawClabe(value: string): boolean {
  return /(?:\d[\s-]*){18}/.test(value);
}
