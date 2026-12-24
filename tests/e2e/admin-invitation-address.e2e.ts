// @e2e-wave: read
/**
 * The address field of `/admin/invitations` stops an address that the server
 * refuses, and says what is wrong with it (Issue #2260).
 *
 * `<input type="email">` alone takes "name.@example.test" and "name@example".
 * The server refuses them, and this screen's text for a refusal does not say
 * what is wrong.
 *
 * Read wave: the browser stops the form, so nothing leaves the page. The
 * fixture fails the test if a request does.
 */
import { test, expect } from "./support/e2e-read-wave";

test("the address field of an invitation stops an address that mail cannot reach", async ({
  page
}) => {
  await page.goto("/admin/invitations");

  const address = page.locator("#create-invitation-address");
  const isValid = () =>
    address.evaluate((input: HTMLInputElement) => input.checkValidity());

  await address.fill("first.last+test@sub-domain.example.test");
  expect(await isValid()).toBe(true);

  for (const refused of [
    "name.@example.test",
    "name..x@example.test",
    "<name@example.test>",
    "name@example.test;",
    "name@example"
  ]) {
    await address.fill(refused);
    expect(await isValid(), refused).toBe(false);
  }

  // The whole way once: the form is not sent, and the cursor is back in the field.
  await address.fill("name.@example.test");
  await page.locator("#create-invitation-name").fill("New Colleague");
  await page.locator("#create-invitation-submit").click();
  await expect(address).toBeFocused();

  // The browser shows this text under its own message.
  await expect(address).toHaveAttribute("title", /\S/);
});
