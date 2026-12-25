import { test } from "node:test";
import assert from "node:assert/strict";
import { upper, reverse, capitalize } from "../src/strings.js";

test("upper", () => assert.equal(upper("abc"), "ABC"));
test("reverse", () => assert.equal(reverse("abc"), "cba"));
test("capitalize", () => assert.equal(capitalize("hello"), "Hello"));
test("skipped example", { skip: "demonstrates skipped-test counting" }, () => {});
