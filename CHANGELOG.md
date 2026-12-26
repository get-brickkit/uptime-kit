# Changelog

Write the next release as a new section at the top, headed with the version and the day of the release, as
`## 0.2.0 (2027-01-31)`. Then run the release workflow on GitHub (Actions → release → Run workflow). It builds the
image, then publishes the release with that section as its notes. A version that is already released is skipped.
wakebird.dev/changelog is made from this file.

## 0.2.3 (2026-12-26)

**When everything goes down at once, Wakebird now takes a breath and tells you all of it.**

### 🌩️ A hundred monitors down, a hundred monitors told

A big outage is when you need your alerts most, and it was when Wakebird lost the most of them. With 100 monitors
down, a chat service that takes only a few messages a second turned about half of the alerts away, and Wakebird gave
them up.

Now the first five arrive at once, as always. The rest come a few seconds later in one message: how many went down,
which ones, and a link. In our test, people knew about all 100 after about 4 seconds, and the phone buzzed six times
and not a hundred. The good news comes the same way.

- **A single alert looks and arrives as before.** So do a few.
- **PagerDuty, Opsgenie, webhooks and Apprise** still get one alert for each monitor, because programs are bad at
  reading lists.
- **"Too many messages" is not a failure.** Wakebird waits as long as the service asks, and does not count it as a
  failed try.
- **A late alert says when.** After more than 5 minutes it reads "went down at 14:05 UTC", because "is down" may no
  longer be true.

**An alert can still get lost** when its channel fails or refuses for more than an hour. The channel says so under
Notifications after about two minutes. For the alerts that must reach you, use a second channel.

### 🐢 One slow channel, one slow channel

A webhook that hung used to keep the other channels waiting. Each channel now has its own line. When one breaks, a
single alert goes ahead to see if it is well again, and the rest wait behind it for up to an hour. That used to be two
minutes.

And a webhook that takes your alert and then thinks about it for a quarter of a minute? It no longer holds up the
others. It can still get the same alert up to 8 times, because silence is not a yes. One that takes the alert and then
answers with an error can get it many times in an hour. Let it answer first and work after.

### 📣 A monitor called @everyone

Name a monitor `@everyone`, and its alerts could call the whole Discord server to the scene. A name is now only a
name, in Discord, Slack and the other chat services that read mentions in plain text.

### 🧱 New bricks, same house

Wakebird now runs on Brick 0.19, which closes two security holes in Brick. **Wakebird was not affected by them.** One
needs a kind of action that Wakebird does not have. For the other, we sent marked passwords and tokens through 0.2.2,
let things fail on purpose, and searched the logs, the database and the answers for them. There is nothing you have to
change or rotate because of this.

### Before you upgrade

Nothing to prepare. Alerts that wait during the upgrade are sent. If you go back to 0.2.2 while alerts still wait, a
monitor with several channels can send those twice.

## 0.2.2 (2026-12-26)

**Wakebird used to keep some bad news to itself. It has been spoken to.**

This release repairs the import from other tools. **If you ever imported from Uptime Kuma or Checkmate, please read
the next part first.** After that it gets more cheerful.

### 🔒 Did you import? Look at your status pages first

**The import made some status pages public.** A page that was not published in Uptime Kuma or Checkmate became an open
page in Wakebird, and nothing said so. Anyone with the address can open it. Delete each page that was not public
before, or give it a password.

**It could also show maintenance windows.** A status page shows the windows of its monitors, with title and times,
even if your old tool did not show them. Delete the windows that visitors must not see.

**From Uptime Kuma, monitors may be missing.** At a DNS monitor for a CAA, SRV, PTR or SOA record, the import stopped.
The monitors after it were not imported, and the plan did not say so.

- **How to find out:** upload the old file again and read only the preview. It creates nothing. The first warning
  names the monitors that are new: those are missing. Push monitors are always in that list. A missing monitor with
  the same address as another one, such as a second DNS monitor for one host, is not: compare those by hand.
- **How to repair it:** the [import docs](https://wakebird.dev/docs/import) have the steps, under "If you imported with
  0.2.1 or older".
- **Check these too, after any earlier import:** monitors that signed in with a client certificate, OAuth2, NTLM or a
  bearer token, monitors behind a proxy, monitors in a paused group (they were not paused), and maintenance in the
  time zone of the server (it was read as UTC).

### 🧳 Moving in, now with a packing list

Everything in your file is now imported, listed under "Left out", or named in a warning, before anything is created.
The same goes for Gatus and Checkmate. One broken entry no longer matters to the rest.

- **More comes along:** bearer tokens, the server's time zone, a pause or maintenance set on a group, and Checkmate's
  request headers.
- **Nothing becomes public by itself.** A maintenance window or a line of a status page that would show visitors
  something they could not see before is left out, by name.
- **Your monitors will alert during a maintenance window that was left out.** Add the window yourself if visitors may
  see its title, or pause the monitors for that time.
- **Stop Uptime Kuma before you copy `kuma.db`.** A copy made while it runs can miss the newest changes, and the
  preview now says so.

### 📭 The mail that never came now leaves a note

When a location without a channel goes quiet, Wakebird mails the owners. If your mail server refused that mail, the
only one who knew was the server's log, and nobody has lunch with the server's log.

Now the location says when it happened and why, under Settings, Locations, and owners and admins see a line above
their monitors. Fix it, choose "Send test mail" in the location's menu, and the note goes away. No mail server at all?
It says that too.

### 🔧 "The check broke at Frankfurt"

Sometimes a check trips over its own feet, and that says nothing about your site. Since 0.2.1 it no longer counts as
"down", but nothing told you about it either.

Now the monitor says where it broke and when, and the log of that location has the reason. If it breaks at every
location, nothing watches your site, so the location's channel or the owners get a message: one for all such monitors,
and at most one an hour for each channel. In PagerDuty and Opsgenie you close that alert by hand.

### 📅 Checked once a day, noticed the same day

If no location answered for a monitor that is checked once a day, it went on saying "Up" for three days. Now three
tries without an answer are enough, which takes about 10 minutes, and it says "Not checked".

### Before you upgrade

Nothing to prepare. Upgrade your locations too: one that still runs 0.2.1 keeps working, but it cannot tell you that a
check broke. If you ever imported from another tool, look at your status pages today, also if you do not upgrade.

## 0.2.1 (2026-12-25)

**Wakebird now tells you when it could not tell you.**

A small release, right after the big one. Nothing new to configure, and a few things you never have to swear at again.

### 📭 The alert that never arrived

Your webhook was deleted in spring. Your site went down in summer. Wakebird tried to call you eight times, wrote a sad
line in a log that nobody reads, and left it there.

Now the channel remembers. Under Notifications it shows the last alert that it could not deliver: when, why, and for
which monitor. Owners and admins also get one line above their monitors, because nobody visits the Notifications page
for fun. It goes away when an alert or **Send test** gets through.

- **A hiccup is not news.** You see it only when all eight tries have failed, which takes about two minutes, or when a
  mail server refuses the mail for good.
- **Your agent can ask too.** `list_channels` and the API give it as `lastFailure`.
- **Still only in the server's log:** the mail to owners about an offline location without a channel, mail to status page
  subscribers, and an entry that Apprise skipped. Wakebird also does not report a broken channel through another channel.

### 🐢 Slow is not down

Some sites have several addresses. If yours needed more than half a second to connect, and its other addresses could not
be reached from your server, Wakebird dropped the one that worked, waited for the ones that did not, and woke you up.
Your site was fine. It was just not a morning person.

Now HTTP and WebSocket checks keep the slow address going while they try the next one. TCP, ping, certificate and mail
checks already did.

### 🤕 A location with a headache no longer gets a vote

When a check crashed inside one of your locations, that location voted "down". Under the rule "any", one bug on one
machine could wake you up for a site that was fine.

Now a crashed check says nothing about your site, and the location counts as silent. Locations that still run 0.2.0 are
understood too. On the server itself, a crashed check still counts as a failure.

If a check crashes at every location and your server is not one of them, you get no alert, and the monitor shows "Not
checked" after three intervals (3 minutes at the least). Wakebird keeps asking: after each interval, or every 5 minutes
when the interval is longer.

### 🔭 The provider's page mumbled, and we heard nothing

An Instatus page could show a major outage and list incidents that Wakebird could not read. You got "No answer". Now you
get the outage.

- **Two people, one monitor.** If one of you changed the address while the other chose components, the choice could vanish
  without a word. Now the second save is refused and asks you to open the form again. An edit form you opened before
  lunch no longer undoes what a colleague chose since.
- **When a check of the page crashes,** its error is no longer repeated for a day as if the provider had said it.

### 🧳 Your own lines in `.env` stay

You added `COMPOSE_FILE` to `.env`, ran the install command to upgrade, and the line was gone. The installer wrote the
whole file anew and kept only what it knew. Now it changes the lines it has to and leaves the rest alone, down to the
comment you wrote at 2 a.m.

It also stops when something is wrong, and saves nothing: a quote with no end, two settings on one line, a second install
in the same folder, or an `.env` that somebody changed while it asked its questions.

### 💾 Backups of the right database

If your `DATABASE_URL` has `dbname`, `host`, `port`, `user` or `password` after the question mark, the backups did not
read it. They could fail, or save another database than the one Wakebird uses. Now they read the address the same way as
the app.

`?database=` used to mean one database to one half of Wakebird and another to the other half. Now all of Wakebird ignores
it. If your address has it, the log says so at the start, and names the database in use.

### 🧹 Smaller things

- **`/team` opens Team.** You got Monitors. Nice page, wrong page. `/settings` now opens your profile.
- **Signing in brings you back** to the page you came for, also after "Forgot your password?" or "Create an account".
- **"Where the time goes"** no longer takes a day off after an upgrade. It shows the failed checks until a successful one
  has been measured, and says so. On the chart, checks that fail during maintenance are now headed "Failed".
- **`type: null` in the API** answers 400 and not 500.

### Before you upgrade

Nothing to prepare. Upgrade the server and the locations in any order. Afterwards:

- **Choose Send test once on each channel.** Alerts that failed before the upgrade are not shown.
- **Is there a `dbname`, `host`, `port`, `user` or `password` after the question mark in your `DATABASE_URL`?** Then check
  that your next backup is of the right database. Older ones may not be.
- **Does the log warn about `database=`?** Take that part out of `DATABASE_URL` and change nothing else in it. Your
  monitors are in the database that the log names.

## 0.2.0 (2026-12-25)

**Wakebird made friends in other cities, bought ten new outfits, and still lost weight.**

This is a big one. The six changes we like most come first, then the smaller ones. Please read
**Security fixes** and **Before you upgrade** at the end.

### 🌍 Is it down, or is it just you?

Until now, Wakebird looked at your sites from one place. When that place had a bad network, you got the call at 3 in the
morning. Your site was fine.

Now you can add locations. A location is the same Docker image on another machine, with no database and no open port. Add
it under Settings, Locations, run the command you get, and tick it on a monitor. The alert then says where:
"Down from Frankfurt and Mumbai, up from This server".

- **You choose the rule.** The monitor is down when most of its locations fail (the default), or any, or all.
- **If your own server loses its line,** too few locations answer to decide, and "most" and "all" let you sleep. After 10
  minutes Wakebird stops waiting for the silent ones, so a line that is down for longer can still cause an alert.
- **If a location goes silent,** you get one message about it.
- **A location sees the request headers and body** of the monitors it checks. Run it only on machines you trust.

### 🎨 Ten outfits for your status page

Your status page had one look: ours. Now it has ten, and none of them need CSS. Midnight is deep blue and wide. Hello is
one very big tick. Directory is for people with forty services and no time.

- **Try it on first.** The editor shows your real page beside the settings: light or dark, desktop or phone, on a good
  day or with something down. Visitors see nothing until you save.
- **Set your brand colour,** and the page picks text that you can read on it. If your brand is red, orange or yellow,
  "Operational" stays green, because an orange "Operational" is a support ticket.
- **The "Built with Brickkit" badge** no longer covers the last lines on a phone. It waits at the end of the page.

Your page keeps the look it has until you choose another. Logo and header image are still web addresses: you cannot
upload a file.

### 📬 "Is it down?" now answers itself

Visitors can leave their email on your status page and get the updates you post, and outages too if you like. Turn it on
in the page's editor. It is off by default and needs a mail server.

Nobody is signed up behind their back. An address gets only a confirmation until its owner presses Confirm, and every
mail has an unsubscribe link.

- **A monitor that goes up and down sends a mail each time.** Give it a retry or two.
- **If your mail server is down for more than about an hour,** the mails that wait for it are lost.

### 🔭 Is it us, or is it them?

Checkout is broken. Half an hour later you find out that your payment provider knew all along. It was on their status
page. Nobody was looking at their status page.

Now a monitor can. Give it the address, and it goes down when they report an outage, in their own words: "Partial outage:
API (Payments are delayed)". It reads pages made with Atlassian Statuspage, Instatus and another Wakebird.

- **Choose the parts you use.** A big provider always has something on fire somewhere. With no parts chosen, the monitor
  is down when any part has an outage.
- **"We could not ask" is not "they are down".** If the page gives no answer, the alert says `[NO ANSWER]`, and your
  uptime figures do not count it.
- **A page is asked once a minute at most,** however short the interval.

### 🪪 Use the login you already have

One more password for one more tool? No, thank you. Connect any OpenID Connect provider, such as Authentik or Keycloak, or
Google or GitHub. Your team gets a button on the sign-in page. The [guide](https://wakebird.dev/docs/sign-in) has the
steps.

- **A provider does not open the door by itself.** New people need an invitation, or an address in a domain that you
  list. Wakebird uses only addresses that the provider has verified.
- **Your team has accounts already?** Each person signs in as before and links the provider under Settings, Profile. If
  someone else made your account or knows its password, reset the password first.
- **You can turn passwords off** with `PASSWORD_SIGN_IN=off`. Do it after everyone has linked. If a person has not, they
  still get their account at the next sign-in with the provider, but its old password, passkeys, sessions and connected
  agents are deleted first.
- **What we tested:** the whole flow with a small OpenID provider of our own, and GitHub with stand-in answers. We have
  not run it against the real Google, GitHub, Authentik or Keycloak. If a step in the guide is wrong, please tell us.

### 🪶 More features, less weight

We looked inside the server and found things it never used. They are gone. We also stopped it from asking the database
about every monitor one by one, like a child on a long drive. With 25 monitors, the dashboard asked 80 questions. Now it
asks a few, however many monitors you have.

- **The download is about 38 MB,** down from 43 MB in 0.1.5. The program inside is 60 MB, down from 75 MB.
- **The dashboard uses 86% less processor time,** and the server gives about 8 times as many answers per second.
- **It uses 57 MB of memory instead of 68 MB** when it is idle, and 76 MB instead of 95 MB under load.

We measured on Linux on ARM. For speed and memory, we compared this version with and without the diet.

### 🚨 Alerts: more ways in, more ways out

- **Prometheus Alertmanager.** Add a monitor of this type and paste its `receivers:` block. A firing alert opens an
  incident, tells your channels and shows on your status page. Two limits: after the first call, silence counts as up,
  and a "resolved" that arrives while the monitor is paused is lost until the alert expires (24 hours, or what you set).
- **Apprise.** Your chat app is not on our list? Point Wakebird at your own Apprise API server, and it reaches the
  services that Apprise supports. Wakebird does not run that server for you. With a saved key, one broken service makes
  Wakebird try again, and the services that work can get the same alert more than once.
- **Edit a channel.** A new token used to mean: delete the channel, add it again, attach it to every monitor again. Now
  choose Edit in its menu. It stays attached to everything.
- **Failed alerts say why.** The server log used to have an empty line. Now it says `the request failed (ECONNREFUSED)` or
  `the mail server refused the login (535 5.7.8, wrong user or password)`, without your secrets. The app itself does not
  show it yet, so look in the log, or press **Send test**.

### 🧭 Finding your way

- **Ctrl+K, and you are there** (Cmd+K on a Mac). Find any monitor, page or setting. Check, pause or resume a monitor.
  What is down is already at the top, looking guilty. It searches the titles of the docs, not the text inside them.
- **Where the time goes.** An HTTP check used to say 900 ms and shrug. Now it says how long DNS, connecting, TLS, waiting
  and downloading took. Point at the chart, or read the bar under it for the day.
- **The chart works with the keyboard.** In 0.1.5 we said that we owe you one. Paid: Tab to the chart, then use Left,
  Right, Home and End.
- **Your first account is made in the browser.** A new server prints a setup link in its log. Open it and fill in the
  form. Anyone with that link can create the first account, so do not share it. `ADMIN_EMAIL` and `ADMIN_PASSWORD` still
  work for scripts.
- **The release notes have a home:** [wakebird.dev/changelog](https://wakebird.dev/changelog), with an RSS feed.

### 🔕 Fewer false alarms, fewer missed ones

- **One dead address is no longer an outage.** TCP, ping and certificate checks tried only the first address of a name.
  Now they try up to eight, and so does your mail. One gap is left: an HTTP or WebSocket check gives up on a first address
  that takes over half a second, and is down if the others cannot be reached.
- **An emoji can no longer hide an outage.** If a long push message was cut in the middle of an emoji, the database
  refused it, and the failure was lost. A quoted JSON answer could do the same. Now the failure is recorded.
- **A push that says it took 34 days** got an error, and its failure was lost. Now a time counts as one day at most.
- **A check that breaks counts as a failure.** A JSON answer with hundreds of thousands of levels stopped the check, and
  the monitor stayed green.

### 🧹 Small things that got on your nerves

- A form that you open right after a save shows what you saved, not the old values.
- If your session ends before you press Save, the sign-in page says that the change was not saved.
- New monitors count as "waiting" everywhere. The filter used to call them Up.
- The test alert says Wakebird. It used to say "Brick uptime", which is nobody.
- A new signing secret no longer pushes the page sideways on a phone.
- The import preview lists a channel that cannot be saved, and says why.
- A monitor's headers can no longer contain `Content-Length` or `Transfer-Encoding`. A monitor that has one keeps
  running without it, so check that it is still up.
- Running the install command again keeps the Wakebird settings that you wrote in `.env` without single quotes. Lines
  for other programs are still removed: keep them somewhere else.
- For API users: an update that only sends `null` for a field that needs a value answers 400, not 500.

### Security fixes

- **Saved secrets could go to another address.** A signed-in member of your team could change where a channel or a monitor
  sends its saved token, key or header values. An owner or admin could do the same with the mail password. Now a saved
  secret goes only to the server it was saved for, and a new server means typing it again. If you have doubts about past
  edits, replace those tokens, keys and passwords at the services that issued them.
- **Invitations stayed open** after the person who sent them left the team, was removed, or was no longer owner or admin.
  Now they end with that right. The upgrade does not remove anybody: look at the list under Settings, Team for a person
  you do not expect.
- **Custom CSS on a status page** could load a file from another site, which could then see who opened the page. Only
  someone who can edit the page could do this. The filter now stops the ways we know, also in CSS that you saved before.
- **The database connection was only partly encrypted** with some settings, such as `ssl=true` or `ssl=require` in
  `DATABASE_URL`. Now every connection is encrypted. `ssl=require` still does not check who the server is, and the log
  says so. Use `sslmode=verify-full` for that.
- **A `DATABASE_URL` with a mistake in it** could put the database password in the log. Now it does not.
- **The image had older busybox and OpenSSL packages** with known holes. It now has the fixed ones.
- **A password reset now also disconnects your agents.** The first reset of an account also removes its older passkeys.

One more that is not a hole, but locked people out: after a change of `AUTH_SECRET`, nobody could sign in. Now everyone
signs in once more. Then enter the mail password again under Settings, Mail. Links in mails that status page subscribers
already have stop working, the unsubscribe link too.

### Before you upgrade

**Everyone:**

1. **Take a backup.** With the install script, in `~/wakebird` (or `~/uptime-kit`):
   `docker compose exec -T db pg_dump -U uptime -Fc uptime_kit > wakebird.dump`
2. **Upgrade with the install command,** not only with `docker compose pull`. It brings a new compose file. Without that
   file, the settings for sign-in with a provider and for how many backups to keep do nothing. If a platform such as
   Coolify runs your compose file, deploy the new version of the file.

**Check these if they are yours:**

- **You have `BACKUP_KEEP_DAILY` or `BACKUP_KEEP_MONTHLY` in `.env`.** The compose file never passed them to the app, so
  30 days and 12 months were kept. With the new compose file, your numbers count. **The next backup deletes the older
  backups beyond them, and they cannot be brought back.** Check the numbers first. If a number is lower than 30 or 12,
  the install command says so before it asks to start the app.
- **Your database is on another machine.** With `ssl=true` or `ssl=verify-full` and a certificate that is not trusted,
  Wakebird now does not start. 0.1.5 did start, with some connections that were not encrypted. For a certificate of your
  own, use `sslmode=verify-full&sslrootcert=/path/to/ca.pem`. The database of the install script is on the same machine
  and needs nothing.
- **You have a keyword or JSON monitor with a response time limit.** These monitors now open a new connection for each
  check, as the others do. Their response time can read higher, so the limit may need to be higher too.
- **You have an email channel with an odd address,** such as `.user@example.com` or `user(x)name@example.com`. It stops
  sending. Ordinary addresses are not affected. Press **Send test** if you are not sure.

**Do not worry about this:** the average response time of an HTTP monitor can jump for a day. It is now taken from checks
that know where their time went, and older checks do not. So at first it is the average of only a few checks.

**If you go back to an older version later,** the older version starts, but it does not know the new things. The safe way
is to restore the backup from step 1. You then lose what was recorded after it. If you keep the database, do this first:

- **Pause or delete Alertmanager monitors.** 0.1.5 checks them as websites, marks them down with "Invalid URL" and sends
  alerts.
- **Pause or delete monitors that follow a provider's status page.** 0.1.5 only sees that the page loads. It says "up",
  also during an outage.
- **Look at monitors with locations.** 0.1.5 checks them from your server only. If a monitor names a private address that
  your server may not reach, it goes down: pause it.
- **Replace Apprise channels.** 0.1.5 cannot send through them.
- **People who only sign in with a provider** need a password first: turn passwords on, then choose
  **Forgot your password?** on the sign-in page.

After every later upgrade of the server, upgrade your locations too.

## 0.1.5 (2026-12-25)

**The response time chart went to the optician.**

### 📈 A chart you can read without squinting

The old chart had steps such as 175 ms, a time axis that said "-18h", and enough dots to knit a sweater. We drew it
again.

- **Round numbers and real clock times.** 100, 200, 300 ms. 6:00 PM. No mental arithmetic at 3 in the morning.
- **Point at it.** You get the time and the response of that moment. (Mouse and touch only for now. Keyboard, we owe you
  one.)
- **An outage is one red band** across the time it lasted, in steps of 10 minutes. We hope you never see one.
- **Fast monitors get to show off.** Say your database answers in 9 ms. The old chart drew that as a flat line on the
  floor. Now the scale fits the monitor, so you can see it wiggle.

### 🙈 The sidebar learned to hide

Collapse the sidebar, and it should show only icons. Ours left bits of its labels sticking out, like a kid behind a
curtain. Now it hides properly.

### Before you upgrade

Nothing to prepare. Your monitors, history, settings and sign-in all stay.

## 0.1.4 (2026-12-25)

**Uptime Kit is now called Wakebird. Same app, better name.**

There are several other projects called UptimeKit, so we picked a name of our own: the bird that wakes you when your
site goes down.

### 🐦 What changed

- The site and docs are at [wakebird.dev](https://wakebird.dev). The old address sends you there.
- The image is `ghcr.io/get-brickkit/wakebird`. The old image name keeps getting new versions too.
- The repository is `get-brickkit/wakebird`. GitHub forwards the old address.
- Checks now send `wakebird/1.0` as their user agent. If a firewall allows `uptime-kit/1.0` by name, change it there.
- A new status page domain is verified with a `_wakebird` TXT record. Domains you already verified stay verified.

### Before you upgrade

Run the install command again and it upgrades the install you have, in the folder it is in. If you pinned a version, it
stops and asks you to choose a new one. If you pinned it on Coolify, Dokploy or Openship, set `WAKEBIRD_VERSION` first:
`UPTIME_KIT_VERSION` is no longer read. Your accounts, monitors, history, API keys and backups stay, and nobody is signed out.

## 0.1.3 (2026-12-24)

**The tidy-up. We went back for the things 0.1.2 left on the floor.**

### 🧹 Stuck incidents, finally closed

In 0.1.2 we said that incidents already stuck open would stay open, and we said sorry. That bothered us. So this update
closes them for you, at the moment your site came back. If something is down right now, its incident stays open, as it
should.

### 🔑 One guesser no longer locks everyone out

Does your status page have a password, and does Uptime Kit sit behind a proxy such as Caddy? Then ten tries by any one
person kept every visitor out for up to a minute. Now each visitor gets their own ten tries.

Your proxy has to pass on the visitor's address in `x-forwarded-for`. Caddy already does. For others, see
[the docs](https://uptime.brickkit.dev/docs).

### 🥦 Vegetables

Brick, the framework that Uptime Kit runs on, fixed three security problems. Uptime Kit does not use the parts that had
them, but you get the fixed version anyway.

### Before you upgrade

Nothing to prepare. The stuck incidents close by themselves the first time the new version starts.

## 0.1.2 (2026-12-24)

**Uptime Kit went on a diet, and learned to count to one.**

### 🪶 Smaller and lighter

The server is now compiled to machine code before it reaches you, instead of carrying a JavaScript engine around just
in case.

- **The download is a third smaller**: 42 MB, down from 64 MB.
- **It uses less than half the memory**: 39 MB, down from 86 MB, after the same short test session.

That small server in the corner that already runs too many things? It just got some room back. (We measured on ARM. Your
numbers will differ a little.)

### 🔔 One outage, one incident

Picture it: your site goes down. You panic and press **Check now**, at the very moment the scheduled check is running.
Both find the site down, and both want to be the one to tell you. So you could get two alerts and two incidents, and
one of them stayed open long after your site was back.

Now the two checks talk to each other. You get one alert and one incident, and it closes when your site is up again.
Go ahead, press **Check now**.

An incident that is already stuck open from before stays open. Sorry about that one.

### Before you upgrade

Nothing to prepare. Your monitors, history, settings and sign-in all stay.

## 0.1.1 (2026-12-24)

- Sign-in now holds when another app that uses Better Auth runs on a parent domain, such as `example.com` next to
  `uptime.example.com`. Everyone signs in once more after this update.

## 0.1.0 (2026-12-14)

The first self-hosted release.

- One-line install: `curl -fsSL https://uptime.brickkit.dev/install.sh | sh`, which also upgrades.
- HTTP(S), TCP, ping, DNS, WebSocket, push and certificate checks, with retries, reminders and maintenance windows.
- Alerts to 15 channel kinds, including email, Slack, Discord, Teams, Telegram and PagerDuty.
- Public status pages with custom domains, passwords, RSS and badges.
- Teams with roles, a REST API and an MCP server for AI agents.
- Imports from Uptime Kuma, Gatus and Checkmate.
- Optional encrypted backups every 6 hours to S3 or R2.
