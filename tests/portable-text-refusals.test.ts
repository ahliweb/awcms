import { describe, expect, test } from "bun:test";

import { describeRefusal } from "../src/lib/ui/admin-field-errors-client";

import {
  describeBodyRefusals,
  readBodyRefusals,
  type BodyRefusalMessages
} from "../src/lib/ui/portable-text-refusals";

const SERVER_SENTENCE = "a sentence of the server";

const messages: BodyRefusalMessages = {
  intro: "Not saved.",
  block: "Block {position}: {reason}",
  card: "Block {position}, {name}: {reason}",
  item: "image {item}",
  more: "Further: {count}.",
  reasons: {
    image_by_address: "by address",
    image_reference_invalid: "bad reference",
    image_not_verified: "not verified",
    thumbnail_invalid: "bad thumbnail",
    link_not_allowed: "bad link",
    gallery_invalid: "bad gallery",
    video_invalid: "bad video",
    block_invalid: "bad block",
    body_invalid: "bad body"
  }
};

const error = (field: string, more: object = {}) => ({
  field,
  message: SERVER_SENTENCE,
  ...more
});

describe("readBodyRefusals", () => {
  test("reads the reason codes of the media gates", () => {
    expect(
      readBodyRefusals([
        error("bodyPortableText", {
          reason: "raw_url_not_allowed",
          blockIndex: 2,
          itemIndex: 0
        }),
        error("bodyPortableText", {
          reason: "thumbnail_not_verified",
          blockIndex: 3
        })
      ])
    ).toEqual([
      { reason: "image_by_address", blockIndex: 2, itemIndex: 0 },
      { reason: "thumbnail_invalid", blockIndex: 3, itemIndex: undefined }
    ]);
  });

  test.each([
    ["bodyPortableText[1].markDefs[0].href", "link_not_allowed"],
    ["bodyPortableText[1].items", "gallery_invalid"],
    ["bodyPortableText[1].items[0]", "gallery_invalid"],
    ["bodyPortableText[1].videoId", "video_invalid"],
    ["bodyPortableText[1].style", "block_invalid"],
    ["bodyPortableText[1]", "block_invalid"],
    ["bodyPortableText", "body_invalid"]
  ])("reads the path %s as %s", (field, reason) => {
    expect(readBodyRefusals([error(field)])[0]?.reason).toBe(reason as never);
  });

  test("names one problem once, and leaves other fields alone", () => {
    expect(
      readBodyRefusals([
        error("title"),
        error("featuredMediaId"),
        error("contentJson", { reason: "raw_url_not_allowed" }),
        error("bodyPortableText[0].style"),
        error("bodyPortableText[0].level")
      ])
    ).toEqual([{ reason: "block_invalid", blockIndex: 0 }]);
  });
});

describe("describeBodyRefusals", () => {
  const blockAt = (index: number) =>
    index === 0
      ? { position: 2, name: "Video — Harbour" }
      : { position: index + 1 };

  test("says which block and why, never in the words of the server", () => {
    const text = describeBodyRefusals(
      readBodyRefusals([
        error("bodyPortableText[0].videoId"),
        error("bodyPortableText", {
          reason: "raw_url_not_allowed",
          blockIndex: 4,
          itemIndex: 1
        })
      ]),
      messages,
      blockAt
    );

    expect(text).toBe(
      "Not saved. Block 2, Video — Harbour: bad video Block 5: image 2: by address"
    );
    expect(text).not.toContain(SERVER_SENTENCE);
  });

  test("counts the problems it does not spell out, and looks up every block", () => {
    const seen: number[] = [];
    const text = describeBodyRefusals(
      [1, 2, 3, 4, 5].map((blockIndex) => ({
        reason: "block_invalid",
        blockIndex
      })),
      messages,
      (index) => {
        seen.push(index);
        return { position: index };
      }
    );

    expect(text).toEndWith("Block 3: bad block Further: 2.");
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("a refusal of the body and of another field", () => {
  const errors = [
    error("title"),
    error("bodyPortableText[0].markDefs[0].href")
  ];

  test("names both", () => {
    const text = describeRefusal(errors, { title: "Title" }, (all) => ({
      text: describeBodyRefusals(readBodyRefusals(all), messages, () => null),
      rest: all.filter((one) => readBodyRefusals([one]).length === 0)
    }));

    expect(text).toBe(
      "Not saved. bad link The server rejected Title. Correct that field and try again."
    );
  });

  test("names the fields when the screen has no sentence of its own", () => {
    expect(
      describeRefusal([error("title")], { title: "Title" }, () => null)
    ).toBe("The server rejected Title. Correct that field and try again.");
  });
});
