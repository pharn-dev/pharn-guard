import { describe, expect, it } from "vitest";
import { DEFAULT_ACCEPT_LABEL, validateAcceptLabel } from "../src/acceptLabel.js";
import { validatePolicy } from "../src/policy/validate.js";
import { CONTRACT_APPROVAL_LABEL } from "../src/spec/types.js";

// CORE-476: the label that approves a task contract is not an accept label. One label for both would let a reviewer who
// approves a contract accept test-integrity blocks they never looked at.

describe("the reserved label", () => {
  it.each(["pharn/contract-approved", "Pharn/Contract-Approved", "  PHARN/CONTRACT-APPROVED "])(
    "%s is refused with a fixed text",
    (value) => {
      expect(validateAcceptLabel(value)).toEqual({
        ok: false,
        error:
          "the accept-label input must not be pharn/contract-approved: that label approves a task contract, and one label must not do both",
      });
    },
  );

  it("a name that only holds it is a label like any other, and the default is not it", () => {
    for (const label of ["pharn/contract-approved-2", "x/pharn/contract-approved", "contract-approved"]) {
      expect(validateAcceptLabel(label)).toEqual({ ok: true, label });
    }
    expect(DEFAULT_ACCEPT_LABEL).not.toBe(CONTRACT_APPROVAL_LABEL);
  });

  it("does not make a policy document invalid, which would drop every other gate of it", () => {
    expect(validatePolicy({ version: 1, test_integrity: { accept_label: CONTRACT_APPROVAL_LABEL } })).toMatchObject({
      ok: true,
    });
  });
});
