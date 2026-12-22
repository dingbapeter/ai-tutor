# Real tutors: a person filmed once

The standard for a Dingba tutor's face is a real human talking. The only
thing that looks like that is footage of a real human, so that is what a
tutor's face is made of: a person is filmed once, for about a minute and
a half, and their own resting video and their own mouth are what the
learner sees. Nothing is generated. Nothing runs on a server. The files
for one tutor are about 400 KB, a hundredth of a 3D character.

This page is for three people: whoever is being filmed, whoever turns the
clip into a tutor, and whoever asks for the permission.

## What the learner sees, and how

Three small files per tutor (`apps/web/public/tutors/<id>/`):

- `idle.mp4` (and `idle.webm`, the same thing for browsers that cannot
  play the first): four to nine seconds of the person at rest, looking at
  the lens, blinking, joined so it loops without a jump.
- `mouth.jpg`: their mouth in each of the fourteen shapes speech uses,
  cut from moments in the clip where they made that shape.
- `face.json`: where the mouth sits in the picture and which picture is
  which shape.

On the phone the resting loop plays. While the tutor speaks, the same lip
sync that drives the 3D faces says which shape the mouth is in at each
instant (worked out from the words, hit as hard as the voice is loud),
and that picture of the person's own mouth is laid over the loop with a
soft edge. A pause in the voice closes the mouth; a quiet voice gets the
smaller version of an open shape; one picture changes to the next over
about two frames of film. Eyes, blinks and breath are the person's own.
If the files cannot be loaded, the drawn face teaches instead.

What it is not: the tutor does not nod, turn or change expression with
the lesson yet, and it holds up at tutor size, not full screen. The voice
is still the synthetic one until real voices are set up.

## For the person being filmed

Set up:

1. Phone on a stand or propped against something, at eye level. Use the
   back camera. No beauty filter.
2. Head and shoulders in the picture, a plain wall behind you, your face
   towards a window in daylight. No window or lamp behind you.
3. Before recording, press and hold on your face on the screen until the
   camera says the focus and exposure are locked. This stops the
   brightness drifting.
4. A quiet room. Keep your head still and your eyes on the lens the whole
   time. This matters more than anything else.

Then, in one take, without stopping:

1. **Rest, 10 seconds.** Mouth closed, relaxed, looking at the lens. Blink
   as you normally do.
2. **The words.** Say each one slowly, twice, and close your mouth fully
   between words:
   mama, fife, think, dad, kick, church, sister, nine, roar, father, bed,
   see, go, you.
3. **Expressions, 3 seconds each**, coming back to rest between them: a
   small smile, a big smile, a concerned look, thinking with your eyes
   up, a slow nod.
4. **Natural speech, 20 seconds.** Explain anything you like, as you
   would to a student.

Send the original file, not a copy from a chat app: chat apps shrink
video, and the detail round the mouth is what is needed. A shared-drive
link or a file-transfer link works.

### The voice recording

After the video, record three minutes of yourself reading the passage
below, in the same quiet room, at your normal teaching pace. If you teach
in more than one language, read it again in each, translating as you go.
It is not used yet. It is what will be needed to let your tutor speak
with your own voice and accent later, and recording it now costs nothing.

> Learning something new is a little like walking into a room in the
> dark. At first you can see nothing, and every step feels uncertain. You
> reach out, you touch a wall, you find the edge of a table. Slowly the
> shape of the room becomes clear. Then somebody switches on the light,
> and you wonder how it ever seemed difficult.
>
> A good teacher does not carry you across the room. A good teacher
> stands beside you and asks the right question at the right moment. What
> do you notice? What would happen if you tried it another way? Which
> part are you sure of, and which part are you guessing? These questions
> are small, but they change everything, because the answer becomes
> yours.
>
> Think of fractions. A quarter of a pizza, three fifths of a journey,
> half of the money in your pocket. Children use these ideas long before
> they write them down. Our job is to join what they already know to the
> marks on the page, with patience, with humour, and with examples from
> their own lives: the market, the football pitch, the kitchen, the bus
> ride to school.
>
> Mistakes are welcome here. A wrong answer is not a failure; it is a
> map of where the thinking went. If you say that seven times eight is
> fifty four, I learn something useful about how you are working it out,
> and together we can fix exactly that. So take your time. Breathe. Read
> the question twice. Check your working. And when you are ready, tell me
> what you think, and why you think it.
>
> Thank you for learning with me today. I will see you again tomorrow,
> and we will pick up just where we left off.

## For whoever makes the tutor

Needs ffmpeg, Node 22.18 or newer and this repository's packages. No GPU.
The clip stays on the computer it is run on.

```
node tools/avatar/film/ingest.mjs clip.mov out-folder
```

About two minutes for a ninety-second clip. It prints what it chose: the
stretch of rest it looped and how many blinks are in it, the moment each
mouth shape was taken from, how far the camera's brightness drifted
(each mouth picture is matched back to the resting frame), and anything
that will show. Then look at `out-folder/review.jpg`: every mouth picture
on one sheet, with the box the lesson page swaps.

How it decides:

- The head in every frame is compared with the head at rest, and every
  frame is laid exactly over the resting one, so a mouth picture taken at
  second 40 sits where the mouth is at second 3.
- Rest means the mouth shut, the head in its place, the eyes on the lens
  and the brows down. A raised brow or a glance away with the mouth shut
  is an expression, not rest, and is never looped. A blink is rest.
- The loop's two ends are the two moments of rest that look most alike,
  both with the eyes open, and its last third of a second fades into the
  frames just before its start.
- A mouth shape is taken only from a frame where the head sits as at
  rest and the mouth is held, not passing through. A wider mouth with the
  head turned loses to a slightly less wide one with the head straight.
- What counts as a blink, or as wide open, is set by that face's own
  range, so heavy lids or a small mouth are read correctly.

It refuses, with the reason and what to do, a clip with no face in view,
no rest at the start, or less than five seconds of rest. It warns about a
head that moved through much of the clip, a loop with no blink, a mouth
shape it could not find, and brightness that changed a great deal.

When the sheet looks right:

```
node tools/avatar/film/install-film.ts <tutor id> out-folder
```

That copies the files beside the site and names them on the tutor in
`config/personas.json` (`film`, and `portrait` for the tutor list). A
tutor with a filmed face shows it in preference to a 3D character.
Commit and deploy.

To try the whole path with no footage at all:

```
node tools/avatar/film/make-test-clip.mjs standin.mp4
```

films the 3D tutor already in the repository following the same script.
A rendered face is not a filmed one: it proves the path, never the look.

Proved by `apps/web/test/film.test.ts` (the player's rules, the clip
decisions on a made-up clip of known numbers, the installer) and
`tools/device/film-probe.mjs` (a real browser, a lesson, the mouth seen
changing on screen where the mouth is and not where the eyes are, and
the drawn face stepping in when the files are missing or nonsense).

## Permission (a draft for your lawyer, not yet legal advice)

Nobody is filmed for Dingba without signing something like this first.
The face and the voice are two separate choices. Only adults are filmed.

> **Permission to appear as a Dingba tutor**
>
> I am over 18. I agree that Dingba may use the video I recorded on
> [date] to show my face as the face of an AI tutor on dingba.ai and its
> apps.
>
> I understand that:
>
> - The tutor will speak words that I did not say. They are written by
>   Dingba's AI tutor during lessons, mostly with children. Dingba's
>   safety rules apply to everything it says.
> - My face will be shown moving in time with those words. It will not be
>   altered to look like anyone else, and no other person's face will be
>   made from mine.
> - Dingba may show my first name, or a tutor name I choose, with my
>   face: [name].
> - I can withdraw this permission at any time by writing to
>   [address]. Dingba will stop showing my face within [14] days and
>   delete the video and everything made from it within [30] days.
> - Dingba will not sell or pass my video to anyone else, and will not
>   use it for anything other than this tutor.
>
> **My voice (a separate choice)**
>
> [ ] I also agree that Dingba may use the voice recording I made on
> [date] to make a voice for this tutor that sounds like me.
>
> [ ] I do not agree. My tutor should use Dingba's own voice.
>
> If I agree, the same promises apply to my voice: it speaks words I did
> not say, it is used only for this tutor, and I can withdraw it
> separately from my face.
>
> Signed, name, date.

Things for the lawyer to settle: whether anything is paid and what that
changes; which country's law applies when tutors film themselves in
several; how long footage is kept after a tutor leaves; and the wording
families see about who their child's tutor is (a real teacher's face, an
AI's words).
