import { test } from "node:test";
import assert from "node:assert/strict";
import { xfaFields, describeXfaField, xfaStorageValues, acroStorageValues } from "../src/renderer/forms.mjs";

// The shape of pdf.js's `allXfaHtml`, cut down to what forms.mjs reads.
const div = (cls, xfaName, children) => ({ name: "div", attributes: { class: cls, ...(xfaName ? { xfaName } : {}) }, children });
const field = (xfaName, input, cls = []) => div(["xfaField", ...cls], xfaName, [{ name: "label", attributes: {}, children: [input] }]);
const radio = (xfaName, dataId, on, checked) => field(xfaName, {
  name: "input", attributes: { type: "radio", dataId, xfaOn: on, xfaOff: "off", checked, "aria-label": `Answer ${xfaName}` },
});

const xfa = {
  name: "div",
  children: [
    div(["xfaPage"], "Page1", [
      div(["xfaSubform"], "form1", [
        div(["xfaSubform"], "Name", [
          field("FamilyName", { name: "textarea", attributes: { dataId: "d1", "aria-label": "Family name" } }),
          field("Age", { name: "input", attributes: { type: "text", dataId: "d2", value: "41" } }, ["xfaReadOnly"]),
        ]),
        div(["xfaExclgroup"], "Alias", [radio("No", "d3", "N", true), radio("Yes", "d3", "Y")]),
        field("Extend", { name: "input", attributes: { type: "checkbox", dataId: "d4", xfaOn: "1", xfaOff: "0" } }),
        field("Country", {
          name: "select",
          attributes: { dataId: "d5" },
          children: [
            { name: "option", attributes: { hidden: true, selected: true }, value: " " },
            { name: "option", attributes: { value: "022" }, value: "France" },
            { name: "option", attributes: { value: "511" }, value: "Canada" },
          ],
        }),
      ]),
    ]),
    // A page header bound to the same data as page 1's name: one field.
    div(["xfaPage"], "Page2", [div(["xfaSubform"], "form1", [div(["xfaSubform"], "Header", [
      field("FamilyName", { name: "input", attributes: { type: "text", dataId: "d1" } }),
    ])])]),
  ],
};

test("XFA fields: names, types, values, options", () => {
  const fields = xfaFields(xfa).map(describeXfaField);
  assert.deepEqual(fields.map((f) => [f.name, f.type, f.value, f.page]), [
    ["form1.Name.FamilyName", "text", null, 1],
    ["form1.Name.Age", "text", "41", 1],
    ["form1.Alias", "radio", "N", 1],
    ["form1.Extend", "checkbox", false, 1],
    ["form1.Country", "dropdown", null, 1],
  ]);
  const [name, age, alias, , country] = fields;
  assert.equal(name.label, "Family name");
  assert.equal(name.multiline, true);
  assert.equal(age.read_only, true);
  assert.deepEqual(alias.options, [{ value: "N", name: "No", label: "Answer No" }, { value: "Y", name: "Yes", label: "Answer Yes" }]);
  assert.deepEqual(country.options, [{ value: "022", label: "France" }, { value: "511", label: "Canada" }]);
});

test("XFA fields show values typed but not yet saved", () => {
  const live = { d1: "Doe", d4: "1", d5: "511" };
  const fields = xfaFields(xfa, (key) => live[key]);
  assert.deepEqual(fields.map((f) => f.value), ["Doe", "41", "N", true, "511"]);
});

test("XFA values resolve to stored data values", () => {
  const fields = xfaFields(xfa);
  assert.deepEqual(xfaStorageValues(fields, {
    "form1.Name.FamilyName": "Doe",
    "form1.Alias": "Yes", // a radio by its field name
    "form1.Extend": true,
    "form1.Country": "canada", // a dropdown by its label, any case
  }), [["d1", "Doe"], ["d3", "Y"], ["d4", "1"], ["d5", "511"]]);
  assert.deepEqual(xfaStorageValues(fields, { "form1.Alias": "N", "form1.Extend": false, "form1.Country": "022" }),
    [["d3", "N"], ["d4", "0"], ["d5", "022"]]);
  assert.deepEqual(xfaStorageValues(fields, { "form1.Alias": false }), [["d3", ""]]);
});

test("XFA values are checked before anything is stored", () => {
  const fields = xfaFields(xfa);
  assert.throws(() => xfaStorageValues(fields, { nope: "x" }), /No form field named "nope"/);
  assert.throws(() => xfaStorageValues(fields, { "form1.Name.Age": "40" }), /read-only/);
  assert.throws(() => xfaStorageValues(fields, { "form1.Country": "Narnia" }), /not an option.*022 \(France\)/);
  assert.throws(() => xfaStorageValues(fields, { "form1.Name.FamilyName": true }), /give a string/);
});

test("AcroForm values through pdf.js: a radio switched off is saved first", () => {
  const widgets = [
    { id: "1R", fieldName: "name", fieldType: "Tx" },
    { id: "2R", fieldName: "yesno", fieldType: "Btn", radioButton: true, buttonValue: "1" },
    { id: "3R", fieldName: "yesno", fieldType: "Btn", radioButton: true, buttonValue: "2" },
    { id: "4R", fieldName: "ok", fieldType: "Btn", exportValue: "Yes" },
    { id: "5R", fieldName: "go", fieldType: "Btn", pushButton: true },
    { id: "6R", fieldName: "pick", fieldType: "Ch", options: [{ exportValue: "a", displayValue: "Apple" }] },
  ];
  assert.deepEqual(acroStorageValues(widgets, { name: "Doe", yesno: "2", ok: true, pick: "Apple" }), [
    [["2R", { value: false }]],
    [["1R", { value: "Doe" }], ["3R", { value: true }], ["4R", { value: true }], ["6R", { value: "a" }]],
  ]);
  assert.deepEqual(acroStorageValues(widgets, { name: "Doe" }), [[["1R", { value: "Doe" }]]]);
  assert.throws(() => acroStorageValues(widgets, { go: "x" }), /No form field named "go"/);
  assert.throws(() => acroStorageValues(widgets, { yesno: "3" }), /not an option/);
  assert.throws(() => acroStorageValues(widgets, { ok: "yes" }), /true or false/);
});

test("XFA copies of one field: fillable if any copy is, radios listed once, a cleared group reads null", () => {
  const tree = {
    name: "div",
    children: [
      // The read-only copy comes first: a header shown on every page.
      div(["xfaPage"], "Page1", [div(["xfaSubform"], "Header", [
        field("Name", { name: "input", attributes: { type: "text", dataId: "n1" } }, ["xfaReadOnly"]),
        div(["xfaExclgroup"], "Sex", [radio("F", "s1", "1"), radio("M", "s1", "2")]),
      ])]),
      div(["xfaPage"], "Page2", [div(["xfaSubform"], "Header", [
        field("Name", { name: "input", attributes: { type: "text", dataId: "n1", "aria-label": "Your name" } }),
        div(["xfaExclgroup"], "Sex", [radio("F", "s1", "1"), radio("M", "s1", "2")]),
      ])]),
    ],
  };
  const fields = xfaFields(tree, (key) => ({ s1: "" })[key]);
  const [name, sex] = fields;
  assert.equal(fields.length, 2);
  assert.equal(name.read_only, false);
  assert.equal(name.label, "Your name");
  assert.deepEqual(sex.choices.map((c) => c.value), ["1", "2"]);
  assert.equal(sex.value, null);
});

test("A name or label shared by several options is refused, not resolved to the first", () => {
  const widgets = [
    { id: "1R", fieldName: "yn", fieldType: "Btn", radioButton: true, buttonValue: "Y", alternativeText: "Do you agree?" },
    { id: "2R", fieldName: "yn", fieldType: "Btn", radioButton: true, buttonValue: "N", alternativeText: "Do you agree?" },
  ];
  assert.throws(() => acroStorageValues(widgets, { yn: "do you agree?" }), /ambiguous.*Y, N/);
  assert.deepEqual(acroStorageValues(widgets, { yn: "N" }), [[["1R", { value: false }]], [["2R", { value: true }]]]);
});

test("AcroForm through pdf.js: a radio group cannot be cleared, checkboxes left off are saved first", () => {
  const widgets = [
    { id: "1R", fieldName: "yn", fieldType: "Btn", radioButton: true, buttonValue: "Y" },
    { id: "2R", fieldName: "yn", fieldType: "Btn", radioButton: true, buttonValue: "N" },
    { id: "3R", fieldName: "kind", fieldType: "Btn", exportValue: "A" },
    { id: "4R", fieldName: "kind", fieldType: "Btn", exportValue: "B" },
  ];
  assert.throws(() => acroStorageValues(widgets, { yn: false }), /cannot be cleared/);
  assert.throws(() => acroStorageValues(widgets, { yn: "" }), /cannot be cleared/);
  assert.deepEqual(acroStorageValues(widgets, { kind: true }), [[["4R", { value: false }]], [["3R", { value: true }]]]);
  assert.deepEqual(acroStorageValues(widgets, { kind: false }), [[["3R", { value: false }], ["4R", { value: false }]]]);
});
