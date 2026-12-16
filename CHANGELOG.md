# CHANGELOG

## 1.9.2 - 2026-12-15

### Fixed
- Recorded playback on continuous high-resolution cameras no longer drops to low quality, and adaptive recordings recover more smoothly when the sharp video lags behind.
- Scrolling quickly down a large camera wall or switching views no longer hits the live stream limit.

## 1.9.1 - 2026-12-11

### Fixed
- Diagnostics no longer says everything looks good when live video fails to start, and avoids testing a camera that is stuck connecting.
- Live video retries quickly with fresh recorder connections when the recorder sends sound without a picture, so affected cameras start without failing first.

## 1.9.0 - 2026-12-10

### Added
- Activity shows everything a camera saw in one event, such as a person and a package together.
- Activity tells sounds apart, such as smoke alarms, glass breaking and sirens, and shows faces and people lingering. Filter by each one, or by any sound.

### Changed
- The activity filter lists only what your cameras can detect, grouped into things seen and things heard.

### Fixed
- When the recorder fails to send a camera's picture, live video now tries again and starts on its own, instead of spinning for as long as anyone kept watching.

## 1.8.0 - 2026-12-07

### Changed
- Live video starts faster. Opening a camera from the wall keeps its picture on screen while the sharper view loads, going back to the wall shows its video right away, and a camera you just watched opens again almost at once.

### Fixed
- Some cameras no longer take 15 seconds or more to show live video when opened full size.
- On iPhone and iPad, swiping in from the left edge goes back instead of opening the sidebar.
- On phones and tablets, tap the video to show or hide its controls.
- Moving the mouse to the back button no longer opens the sidebar over it.

## 1.7.1 - 2026-12-06

### Fixed
- The timeline no longer shows "No recording" for times a camera did record.

## 1.7.0 - 2026-12-04

### Added
- A button at the top of the sidebar hides it, and the camera page now has a button to show it again. Point at either button to see the keyboard shortcut.

## 1.6.0 - 2026-12-04

### Added
- When the timeline is zoomed in, you can slide it to see earlier or later times without changing what's playing: swipe sideways, use Shift with the mouse wheel, drag the row of times, or use the arrows at its ends. Tap the time at the edge to come back to where you're watching.
- You can slide the timeline back into earlier days, as far as your oldest recording, without picking a date. Midnight on the timeline now shows the day, such as "Yesterday" or "Wed, Dec 2".
- Press ⌘K (Ctrl+K on Windows and Linux) or click Go to… to jump to any camera or view by typing part of its name. Add a date or time, like “front door yesterday 3pm”, “dec 3 9am” or “2h ago”, to open the recording at that moment. The cameras and views you opened last are listed first.

### Fixed
- Backups no longer leave two extra files beside each copy in the backups folder. Ones already there are cleared with the next daily backup.

## 1.5.4 - 2026-12-04

### Fixed
- A few minutes of recordings that could still play out of order now play in order.

## 1.5.3 - 2026-12-04

### Fixed
- Jumping to a moment in a recording no longer replays the first few seconds.
- Recordings play in order. Some minutes could jump ahead and back, mostly where little was moving.

## 1.5.2 - 2026-12-03

### Fixed
- Live video comes back on its own after the server that sends it restarts, instead of every camera staying blank until Unifeye is restarted.

## 1.5.1 - 2026-11-20

### Fixed
- The sidebar now opens when you rest the pointer near the left edge of the page, even when the browser window doesn't reach the edge of the screen. The tab for showing it on touch screens is easier to see and now appears on more phones and tablets.

## 1.5.0 - 2026-11-20

### Added
- Live video can go through a relay server (TURN) that you run on a VPS, so people away from the office get real-time video without opening a port on your network, including behind Cloudflare Tunnel. If the relay stops answering, live video plays a few seconds behind until it's back. The diagnostics window shows whether the relay is answering and whether your network can reach it. See docs/turn.md.
- The Live label in the player says whether real-time video comes straight from the server (direct) or through the video relay (relay).
- When the sidebar is hidden, move the pointer to the left edge of the screen to show it. On phones and tablets, swipe in from the left edge or tap the small tab there.

## 1.4.2 - 2026-11-20

### Fixed
- Live video that falls back to the slower connection no longer freezes for good. If it stops, it catches up to live, and reconnects if it's still stuck.
- Live video now plays in Safari and on iPhone for cameras with a microphone, when it can't use the faster connection.

## 1.4.1 - 2026-11-20

### Added
- On the camera wall, pointing at a camera that isn't playing starts it.

### Changed
- When you rewind the camera wall, up to 24 cameras on screen now play their recordings, instead of only the first four. Wall tiles play the lower-resolution recording so they keep up; open a camera to see it in full detail.
- When you rewind the camera wall, cameras just below or above the screen get ready ahead, so they start right away when you scroll to them.
- The camera wall now plays up to 24 cameras at once, live or rewound, up from 9 live. Only cameras on screen play. Set MAX_WALL_STREAMS to change the limit.

### Fixed
- Video no longer shows a black screen while it starts, live or recorded. A still image stays up with a spinner until the video appears.

### Removed
- The WALL_PLAYBACK_STREAMS setting is gone: MAX_WALL_STREAMS now sets how many cameras play on the wall, live or rewound.

## 1.4.0 - 2026-11-20

### Added
- Addresses at chosen email domains can be sent straight to your sign-in provider: set OIDC_EMAIL_DOMAINS, and people who type one on the sign-in page skip the password step.
- Add ?stream=webrtc or ?stream=hls to a camera's address to choose how its live video is sent, which helps test a network.
- Diagnostics now checks the browser. It warns when video can't start on its own, for example in Low Power Mode on iPhone, and when the browser is out of date.

### Changed
- Scrolling or pinching on a timeline now zooms smoothly instead of jumping between fixed levels, and can zoom in as close as one minute.
- The sign-in pages have a roomier new design, in light or dark to match your device.
- People stay signed in for 30 days instead of being signed out after 12 hours without use. Set `SESSION_DAYS` to change how long. `SESSION_ABSOLUTE_HOURS` is replaced by `SESSION_DAYS`, and the idle sign-out (`SESSION_IDLE_MINUTES`) is now off unless you set it.
- Live video plays more evenly. It is now held for a second before it shows, which hides the short pauses many cameras make every couple of seconds. Set LIVE_BUFFER_MS to change how long (0 turns it off).

### Fixed
- Recorded video built during a brief recorder hiccup is fetched again later instead of being kept. It no longer plays out of order or flips between low and high quality every second or two. Where the recorder itself is missing footage in one quality, playback still switches quality there.

## 1.3.0 - 2026-11-19

### Added
- Scrolling or pinching on the timeline zooms it in and out.
- Click a colored event mark on the timeline to jump to that moment. Pointing at one shows what happened and when.

### Changed
- Clicking “Now” at the end of the timeline goes back to live video.
- The timeline is easier to grab: you no longer need to land right on the dot.

## 1.2.2 - 2026-11-18

### Added
- When playback skips a few seconds the recorder didn't record, a short note says so.
- Zoomed in, the timeline shows short breaks in the recording around the parts you've watched.
- When playback reaches a minute or more with nothing recorded, it pauses and says when the
  recording picks up again, with a button to keep playing. Shorter gaps are skipped on their own.

### Fixed
- Recordings from cameras that record in two qualities (adaptive recording) no longer jump back and
  forth in time or repeat moments. Unifeye now reads the recorder's own time for every piece of
  footage, so playback follows the camera's clock and the time under the video matches it. Where the
  recorder itself has no footage, playback skips ahead, as before.
- Saved clips from those cameras follow the same order.

## 1.2.1 - 2026-11-18

### Fixed
- When Unifeye is added to the Dock from Safari, the title bar now matches the light or dark look you
  picked in Unifeye, instead of following the Mac's setting.

## 1.2.0 - 2026-11-18

### Added
- `scripts/update.sh` takes a version number: `1.1.2` for that release, `1.3` for the newest
  1.3.x, or `2` for the newest 2.x.x.
- The camera wall can rewind: press the clock button to open a timeline, and every camera on
  screen plays the same moment. Drag to look back, with pictures as you go. Clips can't be
  saved from the wall; open a camera to save one.
- New `WALL_PLAYBACK_STREAMS` setting: how many cameras on the wall play recorded video at once
  when rewinding (default 4). The rest show a picture every few seconds.
- New `SCRUB_PRELOAD_MS` setting: how long someone pauses while dragging a camera's timeline
  before that moment starts loading (default 500; 0 turns it off).

### Changed
- Dragging along a camera's timeline shows pictures from each moment as you go, and the video
  starts where you let go. Pausing on a moment while dragging starts loading it, so it plays
  sooner when you let go.
- Times in recordings, the timeline and activity now show in the recorder's time zone by default,
  so they match the clock on the video. "My time zone" and others are still in the time zone menu.
- The People list in Admin is more compact and fits without scrolling sideways. View as, sign-in
  settings and password links are in the ⋯ menu on each row.
- Sign out and the light or dark switch are now in the menu that opens when you click your name.

### Fixed
- Activity shows a picture for each motion and detection event again.
- If activity markers fail to load on a camera's timeline, the player tries again on its own.
- Recorded video no longer sometimes jumps back a few seconds as it plays on from one
  minute to the next.
- Saved clips no longer lose a second where part of the clip couldn't be fetched from the recorder.
- Saved clips and playback no longer repeat a moment where the recording switches to high quality.

## 1.1.1 - 2026-11-18

### Fixed
- Live video no longer shows "The server turned some requests away" after reloading the page,
  switching views or opening a second tab.

## 1.1.0 - 2026-11-18

### Fixed
- Recorded video from cameras that record in both low and high resolution now shows
  every moment the recorder kept, in the right order, including moments recorded only
  in high resolution.
- High-resolution footage now lines up with the rest of the recording even when the
  camera has no sound, instead of falling back to low resolution.
- Clips from these cameras keep every recorded frame.

## 1.0.0 - 2026-11-18

### Added
- Live video from your UniFi Protect cameras on a wall of tiles, in real time where the
  network allows and a few seconds behind where it doesn't. Cameras that support it are
  streamed directly, with the recorder as the fallback.
- Recorded video with a rolling 24-hour timeline, activity markers and camera sound.
- Clips: trim a stretch of recorded video and download it. Administrators choose which
  groups may export.
- An Activity page listing what the cameras detected.
- Shared views that administrators build, and private views anyone can make for themselves.
- Camera access by person or group, with tags to organise cameras and switches to grant
  many cameras at once. Nobody sees a camera they weren't given.
- "See as staff", so an administrator can check exactly what someone else sees.
- Sign-in through your identity provider (OIDC), Cloudflare Access, password accounts or
  a code sent by email.
- An audit log of every administrative change, and a daily database backup.
- Diagnostics, under your name in the sidebar: checks the connection, real-time video over
  UDP and TCP, standard video, refused requests and what each tile is doing, with a report
  to copy and send to your administrator.
- Diagnostics shows the version and commit that are running, and whether a newer version
  is available.
- `scripts/update.sh` updates a Docker Compose installation and backs up the database first.
