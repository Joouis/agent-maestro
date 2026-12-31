import * as vscode from "vscode";

import { logger } from "./logger";

const LITERAL_SCHEMA_FIELDS = new Set([
  "default",
  "example",
  "examples",
  "const",
  "enum",
  "required",
  "dependentRequired",
]);

const SCHEMA_MAP_FIELDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

// Schema-valued keywords where Copilot Gemini rejects bare boolean schemas
// (`true` / `false`) with HTTP 400. `additionalProperties` and
// `additionalItems` accept native booleans on Gemini and are intentionally
// excluded.
const BOOLEAN_SCHEMA_KEYWORDS = new Set([
  "items",
  "prefixItems",
  "anyOf",
  "oneOf",
  "allOf",
]);

const MAX_SCHEMA_DEPTH = 100;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function getSchemaTypes(node: Record<string, unknown>): string[] | undefined {
  if (typeof node.type === "string") {
    return [node.type];
  }
  if (Array.isArray(node.type)) {
    const types = node.type.filter((t): t is string => typeof t === "string");
    return types.length > 0 ? types : undefined;
  }
  return undefined;
}

function formatSchemaTypes(types: string[]): string | string[] {
  return types.length === 1 ? types[0] : types;
}

function intersectSchemaTypes(
  parentTypes: string[],
  branchTypes: string[],
): string[] {
  const result: string[] = [];
  for (const bt of branchTypes) {
    let intersected: string | undefined;
    if (parentTypes.includes(bt)) {
      intersected = bt;
    } else if (bt === "integer" && parentTypes.includes("number")) {
      intersected = "integer";
    } else if (bt === "number" && parentTypes.includes("integer")) {
      intersected = "integer";
    }
    if (intersected && !result.includes(intersected)) {
      result.push(intersected);
    }
  }
  return result;
}

function isScalarMatchesType(entry: unknown, typeName: string): boolean {
  if (typeName === "string") {
    return typeof entry === "string";
  }
  if (typeName === "integer") {
    return typeof entry === "number" && Number.isInteger(entry);
  }
  if (typeName === "number") {
    return typeof entry === "number" && Number.isFinite(entry);
  }
  if (typeName === "boolean") {
    return typeof entry === "boolean";
  }
  return false;
}

function isCompatibleScalarForItemTypes(
  entry: unknown,
  itemTypes: string[] | undefined,
): boolean {
  if (entry === null || typeof entry === "object") {
    return false;
  }
  if (!itemTypes || itemTypes.length === 0) {
    return (
      typeof entry === "string" ||
      typeof entry === "number" ||
      typeof entry === "boolean"
    );
  }
  return itemTypes.some((t) => t !== "null" && isScalarMatchesType(entry, t));
}

function isPathTargetedByRef(
  refs: ReadonlySet<string>,
  hasDynamicRef: boolean,
  pointer: string,
): boolean {
  if (hasDynamicRef) {
    return true;
  }
  const prefix = `${pointer}/`;
  for (const ref of refs) {
    if (ref === pointer || ref.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function escapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function decodeFragmentRef(ref: string): string {
  if (!ref.startsWith("#")) {
    return ref;
  }
  try {
    return `#${decodeURIComponent(ref.slice(1))}`;
  } catch {
    return ref;
  }
}

function collectLocalReferences(root: unknown): {
  refs: Set<string>;
  hasDynamicRef: boolean;
} {
  const refs = new Set<string>();
  let hasDynamicRef = false;
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [
    { value: root, depth: 0 },
  ];
  while (stack.length > 0) {
    const { value: cur, depth } = stack.pop()!;
    if (depth >= MAX_SCHEMA_DEPTH) {
      continue;
    }
    if (Array.isArray(cur)) {
      if (seen.has(cur)) {
        continue;
      }
      seen.add(cur);
      for (const item of cur) {
        stack.push({ value: item, depth: depth + 1 });
      }
      continue;
    }
    if (!isPlainRecord(cur)) {
      continue;
    }
    if (seen.has(cur)) {
      continue;
    }
    seen.add(cur);
    if (typeof cur.$ref === "string") {
      if (cur.$ref.startsWith("#/")) {
        refs.add(decodeFragmentRef(cur.$ref));
      } else if (cur.$ref.startsWith("#") && cur.$ref !== "#") {
        // Anchor ref (e.g. `#myAnchor`): conservatively treat like a dynamic ref.
        hasDynamicRef = true;
      }
    }
    if (typeof cur.$dynamicRef === "string") {
      hasDynamicRef = true;
    }
    for (const [key, val] of Object.entries(cur)) {
      if (LITERAL_SCHEMA_FIELDS.has(key)) {
        continue;
      }
      if (SCHEMA_MAP_FIELDS.has(key) && isPlainRecord(val)) {
        for (const subSchema of Object.values(val)) {
          if (key === "dependencies" && Array.isArray(subSchema)) {
            continue;
          }
          stack.push({ value: subSchema, depth: depth + 1 });
        }
        continue;
      }
      stack.push({ value: val, depth: depth + 1 });
    }
  }
  return { refs, hasDynamicRef };
}

/**
 * Copilot Gemini rejects JSON Schema `type: [...]` arrays anywhere inside an
 * `allOf` subtree (e.g. `type: ["boolean", "null"]` or `type: ["string"]`),
 * even though the same arrays are accepted outside `allOf`. Rewrite array
 * `type` inside `allOf` to OpenAPI `nullable: true` (for `[T, "null"]`), a
 * single string `type` (for `[T]`), or `{ anyOf: [...] }` for multi-type lists.
 *
 * When a multi-type list includes `"array"` alongside sibling `items`, move
 * `items` (and any sibling `prefixItems` so tuple semantics stay intact) onto
 * the generated `{ type: "array", items }` branch. If a `$ref` targets
 * `${pointer}/items` or `${pointer}/prefixItems`, leave the node unchanged.
 */
function normalizeTypeArrayInAllOf(
  node: Record<string, unknown>,
  ctx: Pick<NormalizeContext, "inAllOf" | "pointer" | "refs" | "hasDynamicRef">,
): Record<string, unknown> | null {
  const { inAllOf, pointer, refs, hasDynamicRef } = ctx;
  if (!inAllOf || !Array.isArray(node.type)) {
    return null;
  }
  const types = getSchemaTypes(node);
  if (!types) {
    return null;
  }
  const uniqueTypes = [...new Set(types)];
  const hasNull = uniqueTypes.includes("null");
  const nonNullTypes = uniqueTypes.filter((t) => t !== "null");

  const { type: _type, ...rest } = node;
  if (uniqueTypes.length === 1) {
    return { ...rest, type: uniqueTypes[0] };
  }
  if (hasNull && nonNullTypes.length === 1) {
    return { ...rest, type: nonNullTypes[0], nullable: true };
  }

  const hasSiblingItems =
    uniqueTypes.includes("array") && Object.hasOwn(rest, "items");
  const hasSiblingPrefixItems =
    hasSiblingItems && Object.hasOwn(rest, "prefixItems");
  if (
    (hasSiblingItems &&
      isPathTargetedByRef(refs, hasDynamicRef, `${pointer}/items`)) ||
    (hasSiblingPrefixItems &&
      isPathTargetedByRef(refs, hasDynamicRef, `${pointer}/prefixItems`))
  ) {
    return null;
  }

  let nextRest = rest;
  if (hasSiblingItems) {
    const { items: _items, ...withoutItems } = nextRest;
    nextRest = withoutItems;
  }
  if (hasSiblingPrefixItems) {
    const { prefixItems: _prefixItems, ...withoutPrefixItems } = nextRest;
    nextRest = withoutPrefixItems;
  }
  const typeUnion = uniqueTypes.map((t) =>
    t === "array" && hasSiblingItems
      ? {
          type: t,
          ...(hasSiblingPrefixItems ? { prefixItems: rest.prefixItems } : {}),
          items: rest.items,
        }
      : { type: t },
  );
  // Keep sibling constraints out of `{ anyOf: [...] }` when the node already
  // carries a union or object keywords (`properties` / `required`), since
  // Gemini rejects `anyOf` alongside those siblings.
  if (
    Array.isArray(nextRest.anyOf) ||
    Array.isArray(nextRest.oneOf) ||
    Object.hasOwn(nextRest, "properties") ||
    Object.hasOwn(nextRest, "required")
  ) {
    const existingAllOf = Array.isArray(nextRest.allOf) ? nextRest.allOf : [];
    return {
      ...nextRest,
      allOf: [...existingAllOf, { anyOf: typeUnion }],
    };
  }
  return { ...nextRest, anyOf: typeUnion };
}

/**
 * Copilot Gemini accepts `{ anyOf: [...] }` / `{ oneOf: [...] }`, but rejects
 * schema nodes that combine `anyOf` with sibling `type`, `properties`, or
 * `required`, or `oneOf` with sibling `properties` or `required` (for example
 * Microsoft 365 WorkIQ MCP `retrieve.parameters.properties.capabilities.items`).
 * Nested `oneOf` with sibling `type` alone is accepted by Gemini and left
 * untouched.
 *
 * When a nested union node declares no non-empty parent `properties` (either no
 * `properties` or `properties: {}` without sibling closure keywords), push
 * parent `type` and `required` directly into the union branches. At the tool
 * schema root, or when the parent declares non-empty `properties`, closure
 * keywords alongside `properties: {}`, an array schema with `items`, both
 * `anyOf` and `oneOf`, `$ref` branches, or any object branch whose declared
 * `properties` omits a parent `required` key, keep the parent constraints in
 * place (adding `properties: {}` at root so Gemini accepts the top-level object
 * schema) and isolate the union (plus any `required` keys not declared in
 * parent `properties`) inside `allOf`.
 */
function distributeUnionSiblingKeywords(
  node: Record<string, unknown>,
  ctx: Pick<NormalizeContext, "isRoot" | "pointer" | "refs" | "hasDynamicRef">,
): Record<string, unknown> | null {
  const { isRoot, pointer, refs, hasDynamicRef } = ctx;
  const hasAnyOf = Array.isArray(node.anyOf);
  const hasOneOf = Array.isArray(node.oneOf);
  if (!hasAnyOf && !hasOneOf) {
    return null;
  }
  const hasSiblingTrigger =
    (hasAnyOf && Object.hasOwn(node, "type")) ||
    Object.hasOwn(node, "properties") ||
    Object.hasOwn(node, "required");
  if (!isRoot && !hasSiblingTrigger) {
    return null;
  }
  // At root, a non-object schema (e.g. `type: "string"`) is not an object
  // parameter schema we can wrap with `properties: {}`; only handle object or
  // untyped roots.
  const rootTypes = isRoot ? getSchemaTypes(node) : undefined;
  if (isRoot && rootTypes && !rootTypes.includes("object")) {
    return null;
  }

  const parentProps = isPlainRecord(node.properties)
    ? node.properties
    : undefined;
  const parentPropKeys = parentProps ? Object.keys(parentProps) : [];
  const hasNonEmptyParentProps = parentPropKeys.length > 0;
  const hasEmptyParentPropsWithClosure =
    parentProps !== undefined &&
    parentPropKeys.length === 0 &&
    (Object.hasOwn(node, "additionalProperties") ||
      Object.hasOwn(node, "unevaluatedProperties"));

  const singleUnionKey =
    hasAnyOf && !hasOneOf
      ? "anyOf"
      : !hasAnyOf && hasOneOf
        ? "oneOf"
        : undefined;
  const singleUnionBranches =
    singleUnionKey !== undefined
      ? (node[singleUnionKey] as unknown[])
      : undefined;
  const parentRequired = Array.isArray(node.required)
    ? node.required.filter((k): k is string => typeof k === "string")
    : undefined;
  const hasRefBranch =
    singleUnionBranches !== undefined &&
    singleUnionBranches.some(
      (b) =>
        isPlainRecord(b) &&
        (typeof b.$ref === "string" || typeof b.$dynamicRef === "string"),
    );
  // Gemini rejects `required` keys that are missing from a branch's sibling
  // `properties` (including object-capable branches that omit `properties`),
  // so route those unions through Path A (`allOf: [{ required }, { anyOf/oneOf }]`).
  const parentTypes = getSchemaTypes(node);
  const parentNullable = node.nullable === true;
  const effectiveParentTypes =
    parentTypes && parentNullable && !parentTypes.includes("null")
      ? [...parentTypes, "null"]
      : parentTypes;
  const hasBranchMissingParentRequired =
    singleUnionBranches !== undefined &&
    parentRequired !== undefined &&
    parentRequired.length > 0 &&
    singleUnionBranches.some((b) => {
      if (b === true) {
        return (
          effectiveParentTypes === undefined ||
          effectiveParentTypes.includes("object")
        );
      }
      if (!isPlainRecord(b)) {
        return false;
      }
      const bTypes = getSchemaTypes(b);
      const effectiveBTypes =
        bTypes && b.nullable === true && !bTypes.includes("null")
          ? [...bTypes, "null"]
          : bTypes;
      const resultingTypes =
        effectiveParentTypes && effectiveBTypes
          ? intersectSchemaTypes(effectiveParentTypes, effectiveBTypes)
          : (effectiveBTypes ?? effectiveParentTypes);
      const canBeObject =
        resultingTypes === undefined || resultingTypes.includes("object");
      if (!canBeObject) {
        return false;
      }
      if (!isPlainRecord(b.properties)) {
        return true;
      }
      return parentRequired.some(
        (key) => !Object.hasOwn(b.properties as object, key),
      );
    });
  // Gemini requires `items` alongside `type: "array"`, so when an array parent
  // declares `items` alongside a union, keep `type` and `items` on the parent
  // via Path A rather than pushing bare `type: "array"` into branches without
  // `items` (which also avoids stripping valid array-level `enum` branches).
  const hasArrayItemsParent =
    Object.hasOwn(node, "items") && Boolean(parentTypes?.includes("array"));

  // Path A: Root schema, parent with non-empty `properties` (or `properties: {}`
  // with closure keywords), array parent with `items`, node declaring both
  // `anyOf` and `oneOf`, union containing `$ref` branches (Gemini rejects
  // `$ref` with sibling `type` / `required`), or union with a branch whose
  // `properties` omits a parent `required` key. Keep parent constraints in
  // place and isolate the union(s) in `allOf` unless a `$ref` targets the moved
  // `anyOf` / `oneOf` path.
  if (
    isRoot ||
    hasNonEmptyParentProps ||
    hasEmptyParentPropsWithClosure ||
    hasArrayItemsParent ||
    (hasAnyOf && hasOneOf) ||
    hasRefBranch ||
    hasBranchMissingParentRequired
  ) {
    const unionPathTargeted =
      (hasAnyOf &&
        isPathTargetedByRef(refs, hasDynamicRef, `${pointer}/anyOf`)) ||
      (hasOneOf &&
        isPathTargetedByRef(refs, hasDynamicRef, `${pointer}/oneOf`));
    if (unionPathTargeted) {
      return null;
    }
    const declaredPropSet = new Set(parentPropKeys);
    const retainedRequired =
      parentRequired && hasNonEmptyParentProps
        ? parentRequired.filter((k) => declaredPropSet.has(k))
        : [];
    const deferredRequired = parentRequired
      ? hasNonEmptyParentProps
        ? parentRequired.filter((k) => !declaredPropSet.has(k))
        : parentRequired
      : [];

    const existingAllOf = Array.isArray(node.allOf) ? node.allOf : [];
    const nextAllOf: unknown[] = [...existingAllOf];
    if (deferredRequired.length > 0) {
      nextAllOf.push({ required: deferredRequired });
    }
    if (hasAnyOf) {
      nextAllOf.push({ anyOf: node.anyOf });
    }
    if (hasOneOf) {
      nextAllOf.push({ oneOf: node.oneOf });
    }

    const {
      anyOf: _anyOf,
      oneOf: _oneOf,
      required: _req,
      allOf: _allOf,
      ...rest
    } = node;
    const result: Record<string, unknown> = { ...rest };
    if (isRoot) {
      if (!Object.hasOwn(result, "type")) {
        result.type = "object";
      }
      if (!parentProps) {
        result.properties = {};
      }
    }
    if (retainedRequired.length > 0) {
      result.required = retainedRequired;
    }
    result.allOf = nextAllOf;
    return result;
  }

  // Path B: Nested parent with no `properties` (or empty `properties: {}`
  // without closure keywords), no `$ref` branches, and no branch omitting a
  // parent `required` key from its `properties`. Distribute `type` and
  // `required` directly into each branch unless a `$ref` targets this union.
  const unionKey = hasAnyOf ? "anyOf" : "oneOf";
  if (isPathTargetedByRef(refs, hasDynamicRef, `${pointer}/${unionKey}`)) {
    return null;
  }
  const rawBranches = node[unionKey] as unknown[];
  const absorbedParentNullable = Boolean(parentTypes && parentNullable);
  const requiredKeys = parentRequired ?? [];

  let hasUnsatisfiableBranch = false;
  const branches: unknown[] = [];

  for (let branchIndex = 0; branchIndex < rawBranches.length; branchIndex++) {
    const branch = rawBranches[branchIndex];
    if (branch === false) {
      hasUnsatisfiableBranch = true;
      continue;
    }
    if (branch !== true && !isPlainRecord(branch)) {
      branches.push(branch);
      continue;
    }
    let branchObj: Record<string, unknown> =
      branch === true ? {} : { ...branch };

    if (effectiveParentTypes) {
      const branchTypes = getSchemaTypes(branchObj);
      const branchNullable = branchObj.nullable === true;
      const effectiveBranchTypes =
        branchTypes && branchNullable && !branchTypes.includes("null")
          ? [...branchTypes, "null"]
          : branchTypes;
      if (effectiveBranchTypes) {
        const intersected = intersectSchemaTypes(
          effectiveParentTypes,
          effectiveBranchTypes,
        );
        if (intersected.length === 0) {
          hasUnsatisfiableBranch = true;
          continue;
        }
        delete branchObj.nullable;
        branchObj.type = formatSchemaTypes(intersected);
      } else {
        delete branchObj.nullable;
        branchObj.type = formatSchemaTypes(effectiveParentTypes);
      }
    }

    // If propagating parent `type: "array"` created an array-level `enum` on
    // the branch, relocate or strip it immediately.
    const relocatedBranch = relocateArrayLevelEnum(branchObj, {
      ...ctx,
      pointer: `${pointer}/${unionKey}/${branchIndex}`,
    });
    if (relocatedBranch) {
      branchObj = relocatedBranch;
    }

    if (requiredKeys.length > 0) {
      const branchTypesAfter = getSchemaTypes(branchObj);
      // Only attach object `required` to branches that can match an object;
      // Gemini rejects `required` on non-object schemas like `{ type: "string" }`.
      const canBeObject =
        branchTypesAfter === undefined || branchTypesAfter.includes("object");
      if (canBeObject) {
        const branchReq = Array.isArray(branchObj.required)
          ? branchObj.required.filter((k): k is string => typeof k === "string")
          : [];
        branchObj.required = [...new Set([...requiredKeys, ...branchReq])];
      }
    }

    branches.push(branchObj);
  }

  if (branches.length === 0) {
    if (!hasUnsatisfiableBranch) {
      return null;
    }
    const {
      type: _t,
      nullable: _n,
      properties: _p,
      required: _r,
      [unionKey]: _u,
      ...rest
    } = node;
    return {
      ...rest,
      not: {},
    };
  }

  const { type: _t, properties: _p, required: _r, ...rest } = node;
  if (absorbedParentNullable) {
    delete rest.nullable;
  }
  return {
    ...rest,
    [unionKey]: branches,
  };
}

/**
 * Copilot Gemini rejects `enum` declared on `type: "array"` (for example IcM
 * MCP `search_incidents.parameters.properties.severity`). Move compatible
 * scalar enum choices onto `items.enum`, or strip unsupported array-level
 * enums on array schemas.
 */
function relocateArrayLevelEnum(
  node: Record<string, unknown>,
  ctx: Pick<NormalizeContext, "pointer" | "refs" | "hasDynamicRef">,
): Record<string, unknown> | null {
  if (!Array.isArray(node.enum)) {
    return null;
  }
  const types = getSchemaTypes(node);
  if (!types || !types.includes("array")) {
    return null;
  }
  const nonNullTypes = types.filter((t) => t !== "null");
  if (nonNullTypes.length !== 1 || nonNullTypes[0] !== "array") {
    return null;
  }

  const nonNullEnum = node.enum.filter((entry) => entry !== null);
  const { enum: _enumValues, ...rest } = node;
  const itemsTargetedByRef =
    Object.hasOwn(node, "items") &&
    isPathTargetedByRef(ctx.refs, ctx.hasDynamicRef, `${ctx.pointer}/items`);

  // A nullable array with `enum: [null]` only permits `null`. Drop `items`
  // (and redundant `nullable`) alongside narrowing `type` because Gemini
  // rejects `{ type: "null", items: ... }`. When another schema `$ref`s
  // `items`, strip only the unsupported array-level `enum` so the target stays
  // resolvable.
  if (
    nonNullEnum.length === 0 &&
    node.enum.length > 0 &&
    (types.includes("null") || node.nullable === true)
  ) {
    if (itemsTargetedByRef) {
      return rest;
    }
    const { items: _items, nullable: _nullable, ...withoutItems } = rest;
    return {
      ...withoutItems,
      type: "null",
    };
  }

  if (
    itemsTargetedByRef ||
    Array.isArray(node.items) ||
    node.items === false ||
    (isPlainRecord(node.items) &&
      (typeof node.items.$ref === "string" ||
        typeof node.items.$dynamicRef === "string" ||
        Array.isArray(node.items.anyOf) ||
        Array.isArray(node.items.oneOf) ||
        isPlainRecord(node.items.properties) ||
        (Object.keys(node.items).length === 1 &&
          isPlainRecord(node.items.not) &&
          Object.keys(node.items.not).length === 0)))
  ) {
    return rest;
  }

  const items = isPlainRecord(node.items) ? node.items : {};
  const itemTypes = getSchemaTypes(items);
  const hasExistingItemConstraint =
    Array.isArray(items.enum) || Object.hasOwn(items, "const");
  const isCompatibleScalarEnum =
    nonNullEnum.length > 0 &&
    nonNullEnum.every((entry) =>
      isCompatibleScalarForItemTypes(entry, itemTypes),
    );

  if (isCompatibleScalarEnum && !hasExistingItemConstraint) {
    return {
      ...rest,
      items: {
        ...items,
        enum: nonNullEnum,
      },
    };
  }
  return rest;
}

/**
 * Repairs `allOf` nodes whose structure Copilot Gemini rejects:
 *  - Top-level `allOf` without `properties` (typed or untyped) gains
 *    `properties: {}` (and `type: "object"` when omitted).
 *  - Any `allOf` node whose sibling `required` names keys absent from its
 *    sibling `properties` (including empty/missing `properties`) moves those
 *    undeclared keys into an appended `{ required: [...] }` `allOf` entry
 *    (appending preserves existing `#/allOf/N` JSON Pointer indices).
 */
function normalizeAllOfNode(
  node: Record<string, unknown>,
  isRoot: boolean,
): Record<string, unknown> | null {
  if (!Array.isArray(node.allOf)) {
    return null;
  }
  const nodeTypes = getSchemaTypes(node);
  const canBeObject = !nodeTypes || nodeTypes.includes("object");
  const parentProps = isPlainRecord(node.properties)
    ? node.properties
    : undefined;
  const needsRootProps = isRoot && canBeObject && !parentProps;

  const parentRequired = Array.isArray(node.required)
    ? node.required.filter((k): k is string => typeof k === "string")
    : undefined;
  const declaredPropSet = new Set(parentProps ? Object.keys(parentProps) : []);
  const shouldSplitRequired =
    parentRequired !== undefined && parentRequired.length > 0;
  const retainedRequired = shouldSplitRequired
    ? parentRequired.filter((k) => declaredPropSet.has(k))
    : [];
  const deferredRequired = shouldSplitRequired
    ? parentRequired.filter((k) => !declaredPropSet.has(k))
    : [];

  if (!needsRootProps && deferredRequired.length === 0) {
    return null;
  }

  const { required: _req, allOf: _allOf, ...rest } = node;
  const result: Record<string, unknown> = { ...rest };
  if (needsRootProps) {
    if (!Object.hasOwn(result, "type")) {
      result.type = "object";
    }
    result.properties = {};
  }
  if (shouldSplitRequired) {
    if (retainedRequired.length > 0) {
      result.required = retainedRequired;
    }
  } else if (Object.hasOwn(node, "required")) {
    result.required = node.required;
  }
  result.allOf =
    deferredRequired.length > 0
      ? [...node.allOf, { required: deferredRequired }]
      : node.allOf;
  return result;
}

interface NormalizeContext {
  inSchemaPosition: boolean;
  inAllOf: boolean;
  isRoot: boolean;
  pointer: string;
  refs: ReadonlySet<string>;
  hasDynamicRef: boolean;
  depth: number;
  ancestors: WeakSet<object>;
}

function normalizeSchemaNode(
  value: unknown,
  ctx: NormalizeContext,
): { value: unknown; changed: boolean } {
  if (ctx.inSchemaPosition && typeof value === "boolean") {
    return { value: value ? {} : { not: {} }, changed: true };
  }
  if (ctx.depth >= MAX_SCHEMA_DEPTH) {
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    if (ctx.ancestors.has(value)) {
      return { value, changed: false };
    }
    ctx.ancestors.add(value);
    try {
      let anyChanged = false;
      const mapped = value.map((item, index) => {
        const res = normalizeSchemaNode(item, {
          ...ctx,
          isRoot: false,
          pointer: `${ctx.pointer}/${index}`,
          depth: ctx.depth + 1,
        });
        if (res.changed) {
          anyChanged = true;
        }
        return res.value;
      });
      return anyChanged
        ? { value: mapped, changed: true }
        : { value, changed: false };
    } finally {
      ctx.ancestors.delete(value);
    }
  }
  if (!isPlainRecord(value)) {
    return { value, changed: false };
  }
  if (ctx.ancestors.has(value)) {
    return { value, changed: false };
  }

  ctx.ancestors.add(value);
  try {
    let current: Record<string, unknown> = value;
    let nodeChanged = false;

    // Relocate array-level `enum` before `allOf` type-array rewriting and union
    // distribution so nullable array enums like `{ type: ["array", "null"],
    // enum: [null] }` still see `"null"` in `type` and array unions still see
    // `type: "array"` prior to redistribution.
    const relocated = relocateArrayLevelEnum(current, ctx);
    if (relocated) {
      current = relocated;
      nodeChanged = true;
    }

    const distributed = distributeUnionSiblingKeywords(current, ctx);
    if (distributed) {
      current = distributed;
      nodeChanged = true;
    }

    const normalizedType = normalizeTypeArrayInAllOf(current, ctx);
    if (normalizedType) {
      current = normalizedType;
      nodeChanged = true;
    }

    // Run after `normalizeTypeArrayInAllOf` so a newly created `allOf`
    // alongside sibling `required` is also split in a single idempotent pass.
    const normalizedAllOf = normalizeAllOfNode(current, ctx.isRoot);
    if (normalizedAllOf) {
      current = normalizedAllOf;
      nodeChanged = true;
    }

    let childChanged = false;
    const entries = Object.entries(current).map(([key, item]) => {
      if (LITERAL_SCHEMA_FIELDS.has(key)) {
        return [key, item] as const;
      }
      const keyPointer = `${ctx.pointer}/${escapeJsonPointerSegment(key)}`;
      if (SCHEMA_MAP_FIELDS.has(key) && isPlainRecord(item)) {
        let mapChanged = false;
        const nextMap: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(item)) {
          if (key === "dependencies" && Array.isArray(propSchema)) {
            Object.defineProperty(nextMap, propName, {
              value: propSchema,
              enumerable: true,
              configurable: true,
              writable: true,
            });
            continue;
          }
          // Only `properties` is strictly rejected with bare booleans on
          // Gemini (`$defs` / `patternProperties` / `dependentSchemas` accept
          // them).
          const res = normalizeSchemaNode(propSchema, {
            inSchemaPosition: key === "properties",
            inAllOf: ctx.inAllOf,
            isRoot: false,
            pointer: `${keyPointer}/${escapeJsonPointerSegment(propName)}`,
            refs: ctx.refs,
            hasDynamicRef: ctx.hasDynamicRef,
            depth: ctx.depth + 1,
            ancestors: ctx.ancestors,
          });
          if (res.changed) {
            mapChanged = true;
          }
          Object.defineProperty(nextMap, propName, {
            value: res.value,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        if (mapChanged) {
          childChanged = true;
          return [key, nextMap] as const;
        }
        return [key, item] as const;
      }
      const res = normalizeSchemaNode(item, {
        inSchemaPosition: BOOLEAN_SCHEMA_KEYWORDS.has(key),
        inAllOf: ctx.inAllOf || key === "allOf",
        isRoot: false,
        pointer: keyPointer,
        refs: ctx.refs,
        hasDynamicRef: ctx.hasDynamicRef,
        depth: ctx.depth + 1,
        ancestors: ctx.ancestors,
      });
      if (res.changed) {
        childChanged = true;
      }
      return [key, res.value] as const;
    });

    if (!nodeChanged && !childChanged) {
      return { value, changed: false };
    }
    const nextObj: Record<string, unknown> = {};
    for (const [key, val] of entries) {
      Object.defineProperty(nextObj, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return { value: nextObj, changed: true };
  } finally {
    ctx.ancestors.delete(value);
  }
}

/**
 * Normalize MCP tool parameter schemas for Copilot Gemini models, rewriting
 * only constructs that Copilot Gemini rejects with HTTP 400
 * `invalid_request_body`:
 *  1. Array-level `enum` -> `items.enum` (e.g. IcM MCP `search_incidents`).
 *  2. `anyOf` with sibling `type`/`properties`/`required` and `oneOf` with
 *     sibling `properties`/`required` (e.g. WorkIQ MCP `retrieve`), plus
 *     top-level `allOf`/unions without `properties`, undeclared `required` keys
 *     alongside `allOf`, and array `type: [...]` inside `allOf` subtrees.
 *  3. Boolean schemas in positions Gemini rejects (`properties`, `items`,
 *     `prefixItems`, `anyOf`/`oneOf`/`allOf`: `true` -> `{}`, `false` -> `{ not: {} }`,
 *     e.g. ETW MCP `add_condition`).
 */
export function normalizeCopilotToolSchema(value: unknown): unknown {
  const { refs, hasDynamicRef } = collectLocalReferences(value);
  return normalizeSchemaNode(value, {
    inSchemaPosition: false,
    inAllOf: false,
    isRoot: true,
    pointer: "#",
    refs,
    hasDynamicRef,
    depth: 0,
    ancestors: new WeakSet<object>(),
  }).value;
}

export function normalizeToolsForCopilotModel(
  client: vscode.LanguageModelChat,
  tools: vscode.LanguageModelChatTool[] | undefined,
  supportedVendor: string,
): vscode.LanguageModelChatTool[] | undefined {
  const isCopilotGemini =
    client.vendor === supportedVendor &&
    Boolean(
      client.family?.toLowerCase().includes("gemini") ||
      client.id?.toLowerCase().includes("gemini"),
    );
  if (!isCopilotGemini || !Array.isArray(tools) || tools.length === 0) {
    return tools;
  }

  const rewrittenToolNames: string[] = [];
  const nextTools = tools.map((tool) => {
    if (!isPlainRecord(tool.inputSchema)) {
      return tool;
    }
    const normalized = normalizeCopilotToolSchema(tool.inputSchema);
    if (normalized === tool.inputSchema) {
      return tool;
    }
    rewrittenToolNames.push(tool.name);
    return {
      ...tool,
      inputSchema: normalized as object,
    };
  });

  if (rewrittenToolNames.length === 0) {
    return tools;
  }

  logger.debug(
    `Normalized Copilot Gemini tool schema(s) for ${client.id}: ${rewrittenToolNames.join(", ")}`,
  );
  return nextTools;
}
