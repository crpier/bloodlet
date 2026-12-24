# Bloodlet

Bloodlet serves internet radio stations to listeners.

## Language

**Station**:
A named radio service that a **Listener** can tune in to.

**Stream**:
A continuous feed of MP3 audio from a **Station**.

**Catalog**:
The indexed tracks available to **Stations**, including durations, metadata and the information needed to start playback partway through a track.

**Listener**:
A person tuning in to a **Station**.

**Playback session**:
One tune-in by a **Listener** to a **Station**.

**Source**:
An input that supplies tracks or live audio to one or more **Stations**.

**Rotation**:
The order in which a **Station** plays tracks automatically.

**Station clock**:
The shared timeline that determines which track is playing on an automated **Station** and how far into it the broadcast has progressed.

**Station history**:
The recent tracks a **Station** broadcast, including periods when nobody was listening.

**Listening history**:
The tracks an individual **Listener** heard.

**Relay**:
A **Source** that pulls an existing **Stream** from another server for rebroadcast.

**Fallback source**:
The backup **Source** a **Station** uses when its primary programming is unavailable.

**Live takeover**:
A period when a connected broadcaster supplies a **Station**'s audio in place of its automated **Rotation**.

## Access

**Station access**:
The rule that determines who can listen to a **Station**.

**Visibility**:
Whether a **Station** appears in the directory for people who can listen to it.

**Share link**:
A temporary, individually revocable invitation to listen to one **Station** without an account.

**Group**:
A collection of users who share **Grants**.

**Permission**:
The right to perform one action, such as listening to a **Station** or editing its playlist.

**Role**:
A named set of **Permissions** that can be assigned to users and **Groups**.

**Grant**:
An assignment of a **Role** to a user or **Group** for selected **Stations** or the whole server.
