# The update server and its admin page

This is the place from which the Aerogram apps get new versions, and the page on which you decide who gets one and when.
You need it as soon as other people use Aerogram on Windows or from an APK file. Google Play updates its own copies.

It is one small program in the folder `admin/`. It needs no database and no other service, and keeps everything in one data folder.
Whoever gets into it can stop updates, but cannot send anybody a program of their own: the apps only take what was signed with the key on your own computer. They could offer a version again that you signed and took back, see [When a version is bad](#when-a-version-is-bad). This protects people who have the app. Somebody who downloads it here for the first time trusts this server. How that works is in `UPDATES.md`.

Prices and rules were checked on 22 December 2026 and are linked. Look again before you rely on one.

## Where it can run

You need a name for it, such as `updates.example`, from any seller of domains. **Decide on it before you build the first version for other people.** The name is built into the apps, and they ask nowhere else. If you change servers later, keep the name and let it lead to the new one. The name must lead straight to this program: the apps follow no redirect to another address.

| | Good for | Cost |
| --- | --- | --- |
| **A. A small rented server** with Docker | most cases. One bill, and downloads are practically free | about 7 € a month: at [Hetzner](https://www.hetzner.com/cloud/regular-performance/) the CPX02 with 1 GB of memory costs 5.49 € in Finland and 6.49 € in Germany, plus VAT, with 20 TB of downloads |
| **B. A hosting service** that runs the folder for you | no server to look after | [Railway](https://railway.com/pricing): 5 $ a month, which covers the program itself, and 0.05 $ for each GB downloaded. [Render](https://render.com/pricing): 7 $, plus 0.25 $ for each GB of disk, and 0.15 $ for each GB downloaded beyond the first 5 |
| **C. A computer at home or a NAS** behind a tunnel | trying it out, or a few people | nothing: a [Cloudflare tunnel](https://www.cloudflare.com/plans/zero-trust-services/) is free. The computer must stay on |

Downloads count. The Windows program has about 120 MB, so a version for 1,000 devices is 120 GB: nothing extra with A, about 6 $ on Railway and 17 $ on Render. You can also leave the files on GitHub and have only the answers come from here, see [The file lies elsewhere](#the-file-lies-elsewhere).

### A. A small rented server

1. Rent the server with Ubuntu and install [Docker](https://docs.docker.com/engine/install/ubuntu/) on it.
2. At the seller of your domain, let the name lead to the address of the server (an "A record").
3. On the server, get this project and tell it the name:
   ```sh
   git clone <address of the project> aerogram
   cd aerogram/admin
   cp .env.example .env
   nano .env                     # write your name behind DOMAIN=
   docker compose up -d --build
   docker compose logs updates   # shows the setup code
   ```
4. Open `https://<your name>/admin/`. The certificate for https comes by itself within a minute, from the program [Caddy](https://caddyserver.com/docs/automatic-https) that stands in front.

### B. A hosting service

It must be able to run a `Dockerfile` and to keep a folder (a "volume" or "disk"). Without the folder everything is gone at the next start.

1. Connect the project and choose `admin` as the root directory.
2. Add a volume or disk with the path `/data`. 5 GB are plenty to begin with.
3. Set the variable `AEROGRAM_ADMIN_URL` to `https://<your name>`, and enter your name as a custom domain.
4. Set `AEROGRAM_ADMIN_PROXY` to the header in which the service names the visitor: `x-real-ip` on [Railway](https://docs.railway.com/networking/public-networking/specs-and-limits). Afterwards look under Settings, The server: it must show the address of your own connection. Without this all visitors look like one, and somebody who guesses passwords slows down everybody.
5. Run it once only, never as several copies. The setup code is in the log.

#### Render, step by step

`admin/render.yaml` holds all settings for Render, including a disk of 5 GB. Check the branch and the region in it first; the region cannot be changed later.

1. On Render choose New, Blueprint, connect the project and give `admin/render.yaml` as the path of the file. The setup code is in the log.
2. Without a name of your own the server uses the address Render gives it. **Use your own name before you build the apps**, because it is built into them: add it as a custom domain, then set `AEROGRAM_ADMIN_URL` to `https://<your name>`.
3. Look under Settings, The server, from two connections, for example at home and over the phone network. Each time it must show the address of that connection. The file uses the header `cf-connecting-ip`. Render does not document it, so check it. If it does not fit, the page says so in most cases.
4. New versions of the server do not go online by themselves: choose Manual Deploy.

The data is in `/var/data/updates`. The page **Shell** of the service is the console for all commands below, written without `docker compose exec updates`.

### C. At home, behind a tunnel

1. Install [Node.js](https://nodejs.org) 24 or newer, and get this project.
2. In the folder `admin`, write a file `.env`:
   ```sh
   AEROGRAM_ADMIN_DATA=./data
   AEROGRAM_ADMIN_URL=https://updates.example
   AEROGRAM_ADMIN_PROXY=cf-connecting-ip
   ```
3. Start it with `node --env-file=.env server.mjs`. The setup code appears there.
4. Bring your domain to Cloudflare, [make a tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) and let it lead to `http://localhost:8080`.

Cloudflare's free plans are [not meant for handing out large files](https://www.cloudflare.com/service-specific-terms-application-services/). Keep the packages on GitHub in this case, see [The file lies elsewhere](#the-file-lies-elsewhere).

Only to look at it, with invented releases and people: `node test/sample.mjs` in the folder `admin`. It prints the address and the password.
For an empty one on your own computer, without a name: write only the line `AEROGRAM_ADMIN_DATA=./data` into `.env`, start it as in step 3, and open `http://localhost:8080/admin/`. Both work the same on Windows, macOS and Linux.

## The first time

1. Open `https://<your name>/admin/` and type the **setup code** from the output of the server. It proves that the server is yours. It works until the first owner exists; every start before that shows a new one.
2. Choose your address and a password of at least 12 characters. Nothing is ever sent to the address, it is only your name for signing in.
3. **Protect it with your phone**: scan the code with an app such as Google Authenticator, Microsoft Authenticator or 2FAS. Then keep the ten **recovery codes** somewhere else than on that phone.
4. Under **Settings**, add your **public key**. `node tools/release.mjs keys` showed it when you made your key (see `SETUP.md`), and it is in `config/updates.json`. The private key and its passphrase never belong here.
5. Settings also shows the finished text for `config/updates.json`, which must be there before you build the apps.

## Bringing out a version

1. On your computer, build and sign the version as in `SETUP.md`. You get a folder like `release-windows-1.4.2`.
2. Deliver it: `node tools/release.mjs deliver dist/release-windows-1.4.2`. That needs no account, because the server takes only what is signed with a key it knows. The version then lies ready on the first page. **Send update** there brings it to everybody, for all systems at once, and asks for your password. That is all.

To go step by step, or to send it to a few people first:

1. Open **Details** there, or bring the folder yourself under **Releases**, **Bring out a version**. The server checks the signature, whether the file is complete, the system and that the version is higher than the last. If the line breaks, the upload goes on where it was, also after you close the page and choose the folder again within two days.
2. Read and correct what is new. People see these words.
3. Choose who gets it first:
   - **Testers** are people who switched on test versions in the app. **Everyone** is all others and the testers.
     A version signed with `--testers` is refused by the apps of everyone else, even if somebody takes over this server. It cannot be moved to everyone later: build a higher version for that.
   - **5 of 100 devices** is a good start. Each device draws a number for each version, so it is not always the same people. All others go on getting the version before.
   - **Raise it by itself every day** adds some more each day until all have it. Pausing stops it.
4. Look after a day or two whether anybody has trouble, and raise it. Whatever reaches many people asks for your password again: bringing a version to everyone, 50 of 100 devices or more, the daily plan, and changing the words of a version that is out.

The apps ask every six hours, so it takes a day until most devices have seen it. Somebody who presses "Check for updates" gets it at once, whatever number you chose.
New people find a version on `https://<your name>/`: the newest one that all devices get, so a bad one does not reach them first.

For urgent cases, a version can be **Important**: the app tells people right away instead of waiting for a quiet moment. **Oldest version that is still fine** puts a line into older apps that stays until they are updated, and offers them the new version whatever number you chose. The next version takes this line over from the one before; the page says so before you bring it out, and you can leave it out. Mail goes on working there too.

## When a version is bad

1. **Pause.** Nobody new gets it from this second on. This never asks for a password and can be undone. Devices below it are offered the version before, as long as that one is still here.
2. If it is really broken, choose **Take it back**. Then its file cannot be downloaded any more either. This cannot be undone, and its number is used up. If a version is still below it, that one is offered again, and a daily plan it had goes on.
3. Devices that have it already keep it. Apps never go back to a lower version. Correct the mistake, raise the number (1.4.2 to 1.4.3, also if the content is that of 1.4.1), and bring that out. Mark it as important if the bad one does harm.
4. Before you sign that higher version, write the number of the bad one into `config/updates.json`: `"withdrawn": ["1.4.2"]`, and leave it there for all later versions. The list is signed along. From then on the apps refuse the bad version for good, also when somebody else has taken over this server and offers it again. Only devices that have not asked since the new version came out do not know it yet. A number in this list can never be used again.

**The number was a typing mistake**, such as 14.0.0 for 1.4.0: the page warns when the first number jumps. If it is out already, take it back, and then an owner can choose **Free the number** on its page. After that lower versions are taken again. Devices that installed it in the meantime stay on it until a higher one is out, so do this at once or not at all.

## Who may do what

- **Editors** bring out versions and change who gets them.
- **Owners** also manage people, signing keys and whether everybody needs the second step, name files on other websites, and free numbers.

Under **People** you make a link for somebody. It works once and for 48 hours, and you send it yourself. Have a second owner: that is the easiest way back when you lose your password.
**Activity** shows who did what and when, with the values before and after. Nobody can change it, owners neither. No two people here can have the same name, and the address stands beside it.

When you remove somebody or make them an editor, the links they made stop working too.

The server counts how many devices use which version, per day. It keeps no addresses, names or numbers of devices.

## Backup

Everything is in the data folder: `updates.db` and the packages in `files/`. While the server runs, do not simply copy `updates.db`; it may be half written. Use the command, which also works while people download:

```sh
# with Docker (A), in the folder admin
docker compose exec updates node server.mjs backup /data/copy
docker compose cp updates:/data/copy ./copy-2026-12-22
docker compose exec -u node updates rm -r /data/copy     # always: as long as it is there, deleted packages keep their room

# without Docker (C)
node --env-file=.env server.mjs backup ../copy-2026-12-22
```

On the same disk the packages take no second room. When there is not enough, the command says so and leaves nothing behind.

**On Render**, in the Shell: `node server.mjs backup /var/data/copy`. Then fetch it to your computer with `scp -s` or with `wormhole send /var/data/copy`, both described under [Transferring files](https://render.com/docs/disks), and remove it with `rm -r /var/data/copy`. Render also keeps snapshots of the disk for seven days, but advises against bringing a database back from one.

Or stop the server, copy the whole folder, and start it again.

Make a copy after each version. It holds the password hashes and the secrets of the second steps, so keep it where only you can read it.

**Bringing it back**: a copy is a complete data folder. On a new server with Docker, before the first start:
```sh
docker compose create
docker compose cp ./copy-2026-12-22/. updates:/data/
docker compose up -d
```
Without Docker, let `AEROGRAM_ADMIN_DATA` lead to the copy. On Render, bring the copy to `/var/data/copy`, set `AEROGRAM_ADMIN_DATA` to that folder and deploy.

A server that starts from a copy offers nothing at first. The copy does not know what was decided after it was made, for example that a version was bad. Overview lists what waits: take back what was taken back, then let the rest go on.
A folder you copied by hand, or a snapshot of a disk, does not carry that mark. Pause everything yourself then. And versions that came out after the copy are not in it: their numbers are used up all the same, so go on with a higher one.

If all is lost, nothing is lost for the people: the apps go on working and ask again later. Set the server up anew under the same name, enter your public key and bring out the next higher version.
**What must never be lost is your signing key**, which is not on this server.

## Password or phone lost

- **Phone lost**: type one of your recovery codes instead of the six digits. Then choose **New phone** under Settings, which also makes new recovery codes.
- **Password lost, there is another owner**: under People, that owner makes a link with which you set a new one, and can switch off your second step.
- **Nobody can get in**: on the server, this prints a link that works for one hour. It also switches off the second step of that person.
  ```sh
  docker compose exec updates node server.mjs reset mara@aurora.example     # with Docker
  node --env-file=.env server.mjs reset mara@aurora.example                 # without
  ```
  On a hosting service, use its console, on Render the page Shell: `node server.mjs reset …`.
- **"Too many wrong tries"**: wait, it says for how long. A stranger who guesses at your address slows himself down, not the devices you signed in on before. With very many connections he can keep new devices waiting: use a device you signed in on before, or a link from another owner or from the command above. Both work at once. Starting the server again also ends it.

When somebody has seen your password: change it under Settings. That ends every other sign-in of yours and every link that was made for you. Then look at Activity and under People for people and links you do not know: somebody who had your password may have invited himself.

## The file lies elsewhere

The packages can also be on any other website with https, for example in a [GitHub release](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases), which costs nothing, takes files up to 2 GB and has no limit on downloads.
Upload the package there. Then an owner chooses **The file already lies on another website** under Bring out a version, gives it `release.json`, the address that starts the download and the password. The server reads the file and compares it with what you signed, then again every day and whenever more people get it. The apps load it from there and compare again.

Never change or delete that file afterwards. If it changes, the apps refuse it, and the server pauses the version when it notices. Until then, up to a day, somebody who downloads it by hand would get the other file: guard that website as well as this server. When you take a version back, delete it there too.

## Keeping the server itself up to date

```sh
git pull
docker compose build --pull && docker compose pull caddy && docker compose up -d
```

Make a copy before. Downloads that are cut off by the new start go on by themselves.

If only you use the admin page from one place, you can close it for all others. `Caddyfile` has the lines for it.

## All settings

| Variable | |
| --- | --- |
| `AEROGRAM_ADMIN_DATA` | the data folder. Needed. In the container it is `/data` |
| `AEROGRAM_ADMIN_URL` | the address in the browser, like `https://updates.example`, without anything behind it. On Render the address Render gives, when it is missing. Only `localhost` and `127.0.0.1` may do without https |
| `AEROGRAM_ADMIN_PROXY` | who says from where a visitor comes, when a proxy stands in front: `1` for the last entry of `X-Forwarded-For` (Caddy, nginx), or the name of another header. Leave it out when there is no proxy, or anybody could pretend to be somebody else. Overview and Settings warn when it does not seem to fit |
| `AEROGRAM_ADMIN_CERT`, `AEROGRAM_ADMIN_KEY` | files with your own certificate and its key, for running without a proxy. Renewed files are taken within an hour |
| `PORT`, `HOST` | where it listens: 8080 on 127.0.0.1, in the container on all addresses |
| `AEROGRAM_ADMIN_USER` | used by the container: the user, as numbers, it becomes after the start |

`/health` answers with 200 as long as the server works, for whoever watches over it. `/health/room` answers with 503 when less than 1 GB is free on the disk; do not give that one to a hosting service, or it restarts the server again and again.
When the disk is full the apps still get their answers. 16 MB are held back for that moment, in the file `reserve`, so that you can still pause a version and delete old files.  A package can have 600 MB.
With nginx in front, set `client_max_body_size 40m` and `proxy_set_header X-Forwarded-For $remote_addr`.
