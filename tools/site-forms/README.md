# The website's forms: test sign-ups and the contact form

GitHub Pages only serves files; it cannot send email. Both forms on www.froglet.games post to this Google
Apps Script, which runs on Froglet's Google Workspace, keeps each submission on a Google Sheet and sends the
emails. No form ever opens the visitor's email app.

**Contact form** (Support page: Send a Message, Report a Player, Report a Bug; Delete My Data: Request
Deletion): the message is emailed to `CONTACT_TO` (default: Caleb and Shombith) with **Reply** going to the
sender, so you answer from your inbox. Each message is also a row on the **Contact** sheet.

**Test sign-ups** (the Windows, iPhone & iPad and Android cards: email, platform, how they heard about us):
1. A request lands as a row on the **Requests** sheet (Status **Pending**). The tester gets a "we got your
   request" email at once, and Caleb and Shombith get an email with **Approve** and **Decline** links.
2. Approve opens a page with one button (so a mail scanner opening the link changes nothing). Pressing it
   **adds the tester in the store** (below), emails them their confirmation with that platform's steps, and
   marks the row **Approved**. The **Store invite** column says what the store did.
3. Or select rows on the sheet and use the **Testers** menu.
4. Or skip the team: a platform listed in `AUTO_APPROVE` is approved the moment the request arrives, and the
   website tells the visitor "You're in". If the store says no, the request falls back to the team's email.

## Store invites: what Approve does in TestFlight and Google Play (`Invites.gs`)

| Platform | What Approve does | Needs |
|---|---|---|
| iPhone & iPad | Adds the email to an external TestFlight group through the App Store Connect API; Apple emails the TestFlight invitation. An existing tester is added to the group and invited again. | `ASC_*` properties |
| Android | Adds the email to a Google Group through the Cloud Identity Groups API. That group is the tester list of the Play closed test (the Play API can only list groups, not people); the confirmation email carries the Play opt-in link. | `PLAY_TESTER_GROUP`, the Cloud project below |
| Windows | No store API: emails `INSTRUCTIONS_WINDOWS` (for example the Steam playtest link). | nothing new |

A platform that is not set up behaves as before (the email with `INSTRUCTIONS_*`). If the store refuses, the
tester is sent nothing, the row stays **Pending** with the reason under **Store invite**, and Approve can be
pressed again once it is fixed. **Testers > Check store invite setup** tests both without inviting anyone.

**TestFlight, once:**
1. App Store Connect > **Users and Access > Integrations > App Store Connect API** > Team Keys > **+**.
   Name it "Website tester invites", access **App Manager**. Download the `.p8` (only once!). Note the
   **Key ID** and the **Issuer ID** at the top of the page.
2. TestFlight > your app > make (or pick) an **external** group, e.g. "Website testers", and add a build
   that passed Beta App Review. (Apple sends invitations only once the group has a reviewed build.)
3. Script properties: `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY` (open the .p8 in a text editor and
   paste all of it). Run **Testers > Check store invite setup**: it lists the groups with their ids. Copy
   the external group's id into `ASC_BETA_GROUP_ID`.

**Google Play, once:**
1. Google Groups (groups.google.com, as a froglet.studio account): **Create group**, e.g.
   `cosmicshore-testers@froglet.studio`. The account that deploys this script must be its **Owner** or
   **Manager**. In the group's settings, allow **members outside your organisation** (and in the Admin
   console, Apps > Google Workspace > Groups for Business, let owners allow external members: testers use
   Gmail addresses).
2. Play Console > Cosmic Shore > **Test and release > Testing > Closed testing** > your track > **Testers** >
   **Google Groups**: add the group's email. Save. (Internal testing takes only email lists, so use a
   closed track.)
3. Cloud project, because the script calls the Cloud Identity Groups API: in console.cloud.google.com make a
   project (or use Froglet's), **enable "Cloud Identity API"**, and set up the OAuth consent screen as
   **Internal**. Copy the project **number**. In Apps Script: **Project Settings > Google Cloud Platform
   project > Change project**, paste the number.
4. In Apps Script, **Project Settings > Show "appsscript.json" manifest file in editor**, and replace it with
   this folder's `appsscript.json` (it asks for the Groups permission).
5. Script properties: `PLAY_TESTER_GROUP` = the group's email (and `PLAY_PACKAGE` only if it is not
   `com.FrogletGames.CosmicShore`). Run **Testers > Check store invite setup**, authorise, and check it finds
   the group.

**Turning on auto-approve:** set `AUTO_APPROVE` to `ios,android` (or one of them). Leave it empty to keep
deciding each request by hand. `ACK_EMAIL` = `off` stops the "we got your request" email.

**After changing the script:** copy `Code.gs`, `Invites.gs` and `appsscript.json` into the Apps Script project,
then **Deploy > Manage deployments > Edit > Version: New version** (the URL stays the same).

**Tests:** `node tools/site-forms/test.js` runs both files against stand-ins for Google's services and fake
store answers, and checks the App Store Connect token signature with Node's own crypto.

Until it is set up, both forms show a "not open yet / didn't send" message: the site has nothing else that
can send email.

## Setup (about 10 minutes, once)

1. In Google Drive (signed in to your froglet.studio account) create a Google Sheet, e.g. "Cosmic Shore testers".
2. **Extensions > Apps Script**. Replace `Code.gs` with this folder's `Code.gs`, add a script file named
   `Invites` with `Invites.gs`, and replace the manifest with `appsscript.json` (step 4 of Google Play below). Save.
3. **Project Settings (gear) > Script properties**, add:
   | Property | Value |
   |---|---|
   | `APPROVE_SECRET` | any long random string (required; it signs the Approve links) |
   | `NOTIFY_TO` | `caleb@froglet.studio,shombith@froglet.studio` (the default): who reviews test requests |
   | `CONTACT_TO` | who gets contact-form messages, e.g. `support@froglet.games` once that group exists (default: `NOTIFY_TO`) |
   | `REPLY_TO` | where testers' replies go (default: the first `NOTIFY_TO`) |
   | `INSTRUCTIONS_IOS` | e.g. the TestFlight public link and two lines of steps |
   | `INSTRUCTIONS_ANDROID` | e.g. the Play internal-test opt-in link |
   | `INSTRUCTIONS_WINDOWS` | e.g. the Steam playtest or download link |
   Blank lines become paragraphs and links become clickable. An empty one tells the tester the build
   follows in a separate email (send it by hand).
4. **Deploy > New deployment > Web app**: *Execute as* **Me**, *Who has access* **Anyone**. Authorise it
   (it asks for Sheets, sending email as you, and the script service). If the Workspace admin blocks
   "Anyone", allow it for this script in the Admin console, or the site's form can't reach it.
5. Copy the web app URL (ends in `/exec`) into `_data/forms.yml` as `endpoint`, and push. Both forms use it.
6. Reload the sheet once: the **Testers** menu appears.

Try it: send yourself a message from /support (check the email arrives and Reply goes to the sender), then
request test access with your own email, approve it from the email, and check the confirmation.

After editing `Code.gs`, use **Deploy > Manage deployments > Edit > Version: New version** so the
same URL serves the new code (a *new* deployment gets a new URL).

## Limits and safety

- Gmail sends about 1,500 emails a day from a Workspace account: plenty here.
- A hidden field catches bots. A test request with the same email + platform within 10 minutes, or one
  already on the sheet, sends nothing again. The contact form sends one message a minute per sender and at
  most 30 in any 10 minutes. Cells can't start with `=`, `+`, `-` or `@`, so a sign-up can't plant a formula.
- The website never sends the email address to analytics.
- What is collected and why: `/privacy#testers`. Set `tester_retention` and `support_retention` in `_data/legal.yml`.
