import type { AcpForm } from "./drivers/acpManagedController";
import type { InteractionOption, InteractionQuestion } from "./types";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function choices(
  schema: Record<string, unknown>,
): InteractionOption[] | undefined {
  if (Array.isArray(schema.enum) && schema.enum.every(hasText)) {
    const labels = schema.enumNames;
    return schema.enum.map((id, i) => ({
      id,
      label: Array.isArray(labels) && hasText(labels[i]) ? labels[i] : id,
    }));
  }
  const named = schema.oneOf ?? schema.anyOf;
  if (!Array.isArray(named)) {
    return;
  }
  const options: InteractionOption[] = [];
  for (const item of named) {
    if (!isObject(item) || !hasText(item.const)) {
      return;
    }
    options.push({
      id: item.const,
      label: hasText(item.title) ? item.title : item.const,
    });
  }
  return options;
}

/** The live ACP request and the recorded ask_user call share this schema. */
export function readCopilotForm(input: unknown): AcpForm | undefined {
  if (
    !isObject(input) ||
    !hasText(input.message) ||
    !isObject(input.requestedSchema)
  ) {
    return;
  }
  const { properties, required } = input.requestedSchema;
  if (!isObject(properties)) {
    return;
  }
  if (
    required !== undefined &&
    (!Array.isArray(required) || !required.every(hasText))
  ) {
    return;
  }
  const requiredIds = required ? new Set(required) : undefined;
  const entries = Object.entries(properties);
  const questions: InteractionQuestion[] = [];
  const fields = new Map<string, { type: string; optional: boolean }>();
  for (const [id, field] of entries) {
    if (!id || !isObject(field)) {
      return;
    }
    const { type, title, description } = field;
    let options: InteractionOption[] = [];
    if (type === "boolean") {
      options = [
        { id: "true", label: "Yes" },
        { id: "false", label: "No" },
      ];
    } else if (
      type === "array" ||
      (type === "string" && (field.enum || field.oneOf || field.anyOf))
    ) {
      const schema = type === "array" ? field.items : field;
      const values = isObject(schema) && choices(schema);
      if (!values || !values.length) {
        return;
      }
      options = values;
    } else if (type !== "string" && type !== "integer" && type !== "number") {
      return;
    }
    const optional = requiredIds ? !requiredIds.has(id) : false;
    const label = [title, description].filter(hasText).join(" — ");
    questions.push({
      id,
      header: input.message,
      question: label || (entries.length === 1 ? input.message : id),
      options,
      multiSelect: type === "array",
      allowCustomAnswer: true,
      ...(optional ? { optional: true } : {}),
    });
    fields.set(id, { type, optional });
  }
  if (!questions.length) {
    return;
  }
  return {
    questions,
    encode(answers) {
      for (const key of Object.keys(answers)) {
        if (!fields.has(key)) {
          return;
        }
      }
      const content: Record<string, unknown> = Object.create(null);
      for (const [id, { type, optional }] of fields) {
        const values = Object.prototype.hasOwnProperty.call(answers, id)
          ? answers[id]
          : undefined;
        if (!values?.length) {
          if (optional) {
            continue;
          }
          return;
        }
        if (!values.every(hasText)) {
          return;
        }
        const [value] = values;
        // Copilot offers free text even for typed fields and suggested choices.
        if (type === "array") {
          content[id] = values;
        } else if (values.length !== 1) {
          return;
        } else if (
          type === "boolean" &&
          (value === "true" || value === "false")
        ) {
          content[id] = value === "true";
        } else if (type === "integer" || type === "number") {
          const parsed = Number(value);
          content[id] = (
            type === "integer"
              ? Number.isSafeInteger(parsed)
              : Number.isFinite(parsed)
          )
            ? parsed
            : value;
        } else {
          content[id] = value;
        }
      }
      if (!Object.keys(content).length) {
        return;
      }
      return content;
    },
  };
}

/** Prefer recorded field values to splitting the CLI's comma-separated display text. */
export function copilotQuestionAnswers(
  response: unknown,
): Record<string, string> | undefined {
  if (
    !isObject(response) ||
    response.responseKind !== "ask_user" ||
    (response.action !== undefined && response.action !== "accept") ||
    !isObject(response.content)
  ) {
    return;
  }
  const form = readCopilotForm(response);
  if (!form) {
    return;
  }
  const questionById = new Map(form.questions.map((q) => [q.id, q]));
  for (const key of Object.keys(response.content)) {
    if (!questionById.has(key)) {
      return;
    }
  }
  const hasExplicitRequired = Array.isArray(
    (response.requestedSchema as Record<string, unknown>).required,
  );
  const answers: Record<string, string> = Object.create(null);
  let answeredCount = 0;
  for (const { id, options, optional } of form.questions) {
    if (!Object.prototype.hasOwnProperty.call(response.content, id)) {
      if (hasExplicitRequired && !optional) {
        return;
      }
      continue;
    }
    const raw = response.content[id];
    const values = Array.isArray(raw) ? raw : [raw];
    if (
      !values.length ||
      !values.every(
        (v) => hasText(v) || typeof v === "number" || typeof v === "boolean",
      )
    ) {
      return;
    }
    answers[id] = values
      .map((v) => options.find((o) => o.id === String(v))?.label ?? String(v))
      .join(", ");
    answeredCount++;
  }
  return answeredCount > 0 ? answers : undefined;
}
