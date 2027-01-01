# MUSUBI

Synced listening for up to four people. Start a room, share the invite link, choose a song.

Render build command: `unzip -o duet-iphone.zip && npm install`. Start command: `npm start`.

Chat, song files, titles, links and voice set-up are end-to-end encrypted with a key taken from the room code. Songs are held only temporarily. Keep files under 25 MB. Music-app links open in that app and are not synced.

YouTube search needs a YouTube Data API v3 key set as the YOUTUBE_API_KEY environment variable on Render. Pasting a YouTube link works without it. YouTube songs need MUSUBI open with the screen on.

Themes (White, Blue, Red) are under Settings. The queue is shared by the room, with Autoplay, Next and Previous. Uploaded songs keep playing with the screen locked on most phones; YouTube videos do not.

Autoplay: after the last video in the queue, another from the same channel is added.
