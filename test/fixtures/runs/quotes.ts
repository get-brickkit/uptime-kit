import { expect, it } from "bun:test";
import { STOPPED } from "../../db";

it("quotes the line of a run that lost its database", () => expect(STOPPED).toBe(""));
