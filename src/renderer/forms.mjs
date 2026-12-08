// Form fields as MCP clients see them, for the two kinds of form pdf.js fills
// through its annotation storage instead of pdf-lib:
//  - pure XFA forms (Adobe LiveCycle "dynamic" forms, e.g. Canadian IRCC forms):
//    pdf.js lays them out as HTML (`pdfDocument.allXfaHtml`) and, on save,
//    writes the stored values into the XFA datasets packet;
//  - AcroForm fields of files pdf-lib cannot rewrite safely (encrypted, or
//    carrying an XFA copy of the data that Adobe reads instead of the fields).
// No DOM or pdf.js import here, so the logic is unit-tested in Node.

const INPUTS = new Set(["input", "textarea", "select"]);

const classes = (node) => node?.attributes?.class ?? [];

// A choice is {value, label?, name?}; a client may give any of the three. A
// name or label shared by several choices (radios that all carry the group's
// tooltip, say) picks none of them rather than silently the first.
function pickChoice(choices, wanted, field) {
  const w = String(wanted);
  const lower = w.trim().toLowerCase();
  const only = (key) => {
    const hits = choices.filter((c) => c[key]?.trim().toLowerCase() === lower);
    if (hits.length > 1) throw new Error(`"${w}" is ambiguous for "${field}": give one of ${hits.map((c) => c.value).join(", ")}`);
    return hits[0];
  };
  const hit = choices.find((c) => c.value === w) ?? only("name") ?? only("label");
  if (hit) return hit.value;
  const shown = choices.slice(0, 12).map((c) => c.label && c.label !== c.value ? `${c.value} (${c.label})` : c.value);
  const more = choices.length > shown.length ? `, … ${choices.length - shown.length} more (see get_form_fields)` : "";
  throw new Error(`"${w}" is not an option of "${field}": ${shown.join(", ")}${more}`);
}

function publicChoices(choices) {
  return choices.map(({ value, label, name }) => (label && label !== value) || name ? { value, ...(name ? { name } : {}), ...(label ? { label } : {}) } : value);
}

// ---------- pure XFA ----------

// Walks pdf.js's XFA HTML tree. A field is named by the XFA names of the
// subforms around it ("form1.Page1.PersonalDetails.Name.FamilyName"): the
// names Adobe shows, stable across calls. Fields bound to the same data node
// (a name repeated in every page header) are one field: filling it fills all.
export function xfaFields(root, storedValue = () => undefined) {
  const byData = new Map();
  const names = new Map(); // name -> dataId, to tell apart homonyms
  const walk = (node, path, page, ctx) => {
    if (!node || typeof node !== "object") return;
    const a = node.attributes ?? {};
    const cls = classes(node);
    let here = path;
    if (a.xfaName && !cls.includes("xfaPage")) here = path ? `${path}.${a.xfaName}` : a.xfaName;
    if (cls.includes("xfaExclgroup")) ctx = { ...ctx, group: here };
    if (cls.includes("xfaField")) {
      ctx = { ...ctx, fieldName: a.xfaName, readOnly: cls.some((c) => c === "xfaReadOnly" || c === "xfaDisabled" || c === "xfaNonInteractive") };
    }
    if (INPUTS.has(node.name) && a.dataId) {
      addInput(node, a, here, page, ctx);
      return;
    }
    for (const child of node.children ?? []) walk(child, here, page, ctx);
  };
  const addInput = (node, a, path, page, ctx) => {
    const radio = a.type === "radio";
    let field = byData.get(a.dataId);
    if (!field) {
      let name = radio ? ctx.group ?? path : path;
      for (let k = 2; names.has(name) && names.get(name) !== a.dataId; k++) name = `${radio ? ctx.group ?? path : path}#${k}`;
      names.set(name, a.dataId);
      const type = radio ? "radio" : a.type === "checkbox" ? "checkbox" : node.name === "select" ? "dropdown" : "text";
      field = { name, type, value: null, page, read_only: !!ctx.readOnly, label: a["aria-label"] || null, dataId: a.dataId, choices: [] };
      if (node.name === "textarea") field.multiline = true;
      byData.set(a.dataId, field);
    } else {
      // Another copy of the same data (a header repeated on each page, which
      // can be read-only there): fillable if any copy is.
      field.read_only &&= !!ctx.readOnly;
      if (!radio) field.label ||= a["aria-label"] || null;
    }
    if (radio) {
      const seen = field.choices.some((c) => c.value === a.xfaOn);
      if (!seen) field.choices.push({ value: a.xfaOn, name: ctx.fieldName, label: a["aria-label"] || null });
      if (a.checked) field.value = a.xfaOn;
      // The group has no label of its own: its radios' labels say what it asks.
      field.label = null;
    } else if (a.type === "checkbox") {
      Object.assign(field, { on: a.xfaOn, off: a.xfaOff });
      field.value = !!a.checked;
    } else if (node.name === "select") {
      for (const o of node.children ?? []) {
        if (o.name !== "option" || o.attributes?.value == null) continue;
        field.choices.push({ value: String(o.attributes.value), label: o.value ?? null });
        if (o.attributes.selected) field.value = String(o.attributes.value);
      }
    } else {
      field.value = a.value ?? a.textContent ?? null;
    }
  };
  (root?.children ?? []).forEach((page, i) => walk(page, "", i + 1, {}));
  const fields = [...byData.values()];
  for (const f of fields) {
    const live = storedValue(f.dataId);
    if (live === undefined || live === null) continue;
    // A radio group cleared by fill_form stores "": nothing is selected.
    f.value = f.type === "checkbox" ? live === f.on : f.type === "radio" && live === "" ? null : live;
  }
  return fields;
}

export function describeXfaField({ name, type, value, page, read_only, label, choices, multiline }) {
  const out = { name, type, value, page, read_only };
  if (label) out.label = label;
  if (multiline) out.multiline = true;
  if (choices.length) out.options = publicChoices(choices);
  return out;
}

// values: {name: string | boolean} -> [[dataId, storedValue], ...]. Checks
// every name and value before anything is stored.
export function xfaStorageValues(fields, values) {
  const byName = new Map(fields.map((f) => [f.name, f]));
  return Object.entries(values).map(([name, value]) => {
    const f = byName.get(name);
    if (!f) throw new Error(`No form field named "${name}" (see get_form_fields)`);
    if (f.read_only) throw new Error(`Field "${name}" is read-only`);
    if (f.type === "checkbox") {
      if (typeof value === "boolean") return [f.dataId, value ? f.on : f.off];
      return [f.dataId, pickChoice([{ value: f.on, name: "on" }, { value: f.off, name: "off" }], value, name)];
    }
    if (Array.isArray(value)) throw new Error(`Field "${name}" takes a single value`);
    if (f.type === "radio") {
      // false / "" clears the group, as unticking does in Adobe.
      if (value === false || value === "") return [f.dataId, ""];
      return [f.dataId, pickChoice(f.choices, value, name)];
    }
    if (f.type === "dropdown") return [f.dataId, value === "" ? "" : pickChoice(f.choices, value, name)];
    if (typeof value === "boolean") throw new Error(`Field "${name}" is a text field: give a string`);
    return [f.dataId, String(value)];
  });
}

// ---------- AcroForm through pdf.js ----------

// widgets: pdf.js annotation data of every Widget, in page order, each with a
// `page` number. values: {fieldName: value}. Returns two phases of
// [annotationId, {value}] entries: pdf.js writes each widget it saves into the
// XFA datasets too, a radio turned off writing an empty value, so a radio
// switched off must be saved before the one switched on, not after it.
export function acroStorageValues(widgets, values) {
  const off = [], on = [];
  for (const [name, value] of Object.entries(values)) {
    const ws = widgets.filter((w) => w.fieldName === name && !w.pushButton);
    if (!ws.length) throw new Error(`No form field named "${name}" (see get_form_fields)`);
    if (ws[0].readOnly) throw new Error(`Field "${name}" is read-only`);
    const w = ws[0];
    if (w.fieldType === "Tx") {
      if (typeof value !== "string") throw new Error(`Field "${name}" is a text field: give a string`);
      for (const x of ws) on.push([x.id, { value }]);
    } else if (w.fieldType === "Btn" && w.radioButton) {
      // pdf.js turns a radio off by its appearance only, leaving the group's
      // value (/V) on the old choice: a cleared group would come back selected.
      if (value === false || value === "") throw new Error(`Field "${name}" is a radio group: give one of its options (it cannot be cleared on this form)`);
      const target = pickChoice(ws.map((x) => ({ value: x.buttonValue, label: x.alternativeText || null })), value, name);
      for (const x of ws) (x.buttonValue === target ? on : off).push([x.id, { value: x.buttonValue === target }]);
    } else if (w.fieldType === "Btn") {
      if (typeof value !== "boolean") throw new Error(`Field "${name}" is a checkbox: give true or false`);
      // Checkboxes sharing a name act as one; each widget keeps its own export
      // value. The ones left off write an empty XFA value too: save them first.
      for (const x of ws) {
        const checked = value && x.exportValue === w.exportValue;
        (checked ? on : off).push([x.id, { value: checked }]);
      }
    } else if (w.fieldType === "Ch") {
      const choices = (w.options ?? []).map((o) => ({ value: o.exportValue ?? o.displayValue, label: o.displayValue }));
      const pick = (v) => (choices.length ? pickChoice(choices, v, name) : String(v));
      const v = Array.isArray(value) ? value.map(pick) : typeof value === "string" ? pick(value) : null;
      if (v === null) throw new Error(`Field "${name}" takes an option value`);
      for (const x of ws) on.push([x.id, { value: v }]);
    } else {
      throw new Error(`Field "${name}" (${w.fieldType}) is not fillable`);
    }
  }
  return [off, on].filter((phase) => phase.length);
}
