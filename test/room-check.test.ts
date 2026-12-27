import { describe, expect, it } from "vitest";
import { roomProblems } from "../src/room-check.js";

describe("the startup room check names what is missing (#301)", () => {
  it("a lead with its DM with the owner is fine with just its work room and the DM", () => {
    expect(roomProblems({ who: "lead-hpc", rooms: ["!w", "!dm"], ownerRoom: "!sir", ownerDm: "!dm", workRooms: ["!w"], ownerDelivery: "dm" })).toEqual([]);
  });

  it("a lead that is not in its work room is named with the room", () => {
    const p = roomProblems({ who: "lead-hpc", rooms: ["!dm"], ownerRoom: "!sir", ownerDm: "!dm", workRooms: ["!w"], ownerDelivery: "dm" });
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("lead-hpc is not a member of its work room !w");
  });

  it("a lead with no DM and no membership of #sir is told so at startup", () => {
    const p = roomProblems({ who: "lead-hpc", rooms: ["!w"], ownerRoom: "!sir", workRooms: ["!w"], ownerDelivery: "owner" });
    expect(p.join("\n")).toContain("not a member of the owner's room !sir");
    expect(p.join("\n")).toContain("has no direct room with the owner");
  });

  it("a superagent not in a lead's work room is named with the account and the room", () => {
    const p = roomProblems({ who: "superagent", rooms: ["!sir"], ownerRoom: "!sir", workRooms: ["!w"], ownerDelivery: "owner" });
    expect(p).toEqual([expect.stringContaining("superagent is not a member of its work room !w")]);
  });
});
