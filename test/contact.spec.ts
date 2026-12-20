import { expect } from "chai";
import request from "supertest";
import { afterEach, beforeEach, describe, it } from "mocha";
import app from "../src/app";
import { lastEmailTo, outbox } from "./mail";

const INBOX = "hello@cafton.test";
const valid = {
  name: "Maria <b>Santos</b>",
  email: "maria@example.com",
  topic: "help",
  message: "The Register won't print on my 58 mm printer.\nWhat should I check?",
};
const send = (body: object) => request(app).post("/api/contact").send(body);

describe("POST /api/contact", () => {
  const original = process.env.CONTACT_EMAIL;
  beforeEach(() => {
    process.env.CONTACT_EMAIL = INBOX;
    outbox.length = 0;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.CONTACT_EMAIL;
    else process.env.CONTACT_EMAIL = original;
  });

  it("emails the message to Cafton, with replies going to the sender, and needs no sign-in", async () => {
    const res = await send(valid);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);

    const mail = lastEmailTo(INBOX);
    expect(mail, "an email to the contact inbox").to.not.equal(undefined);
    expect(mail).to.include({ replyTo: "maria@example.com" });
    expect(mail!.subject).to.equal("Help with the app · Maria <b>Santos</b>");
    // What people typed is shown as text, never as markup, and keeps its line breaks.
    expect(mail!.html).to.include("Maria &lt;b&gt;Santos&lt;/b&gt;");
    expect(mail!.html).to.include("58 mm printer.<br>What should I check?");
  });

  it("refuses a missing or invalid field, and an unknown topic", async () => {
    for (const body of [
      { ...valid, name: "" },
      { ...valid, email: "not-an-email" },
      { ...valid, topic: "sales-pitch" },
      { ...valid, message: "Hi" },
    ]) {
      expect((await send(body)).status, JSON.stringify(body)).to.equal(400);
    }
    expect(outbox).to.have.length(0);
  });

  it("quietly drops a message that filled in the hidden field (a bot)", async () => {
    const res = await send({ ...valid, website: "https://spam.example" });
    expect(res.status).to.equal(200);
    expect(outbox).to.have.length(0);
  });

  it("says the form is unavailable when no inbox is set", async () => {
    delete process.env.CONTACT_EMAIL;
    const res = await send(valid);
    expect(res.status).to.equal(503);
    expect(outbox).to.have.length(0);
  });
});
