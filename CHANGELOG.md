# Changelog

## [0.11.0] - 2026-12-22

### Added

- Explore a circular district with a cutaway edge and layered clouds. Follow a guided walk from the bus shelters past the theatre and the focal home.
- Hide the interface and plan labels for an unobstructed view. Tap the scene or press Escape to restore the controls without leaving the current view.
- Exercise both walks to the theatre and both southern crossings. Measure camera motion and layer changes across twelve optional desktop scenarios.

- Add five selectable, estimated buildings around the junction and a walkable tiled forecourt with a column-supported canopy at Sik Dak Fook.

- Add two sheltered bus stops and planted traffic islands near Đại Quang with collision boundaries for walking and traffic.

### Changed

- Share aligned building geometry across rendering, picking, walking and simulated traffic. Preserve the survey geometry for confidence inspection.
- Prepare street geometry ahead of time, reduce distant facade detail and separate junction priority from turn conflict checks.
- Animate walking and motorbike joints from travel distance and turn curvature, dim windows at staggered hours and pan passing scooters relative to the camera.
- Detail the theatre doors and shop shutters, remove the floating home label and trim unused starter components and dependencies.

- Fit parked scooters to sidewalk height, branch the trees near the junction and light recessed entrances from their doorways.

- Illustrate the bank wing and residential shop row west of the junction, refine the southeast balconies and shopfronts, and distinguish the illustrative home model from the adjacent lighting shops.

- Refine the illustrated intersection with glazed shopfronts, curved balcony rails, planters, corrugated roofs and illuminated signs anchored to the existing neighborhood geometry.
- Illustrate the northeast yard and kiosk, restore the source buildings during confidence inspection, and fit pitched roofs to the eastern buildings and individual shop bays.
- Document the T5 field survey with photo references, measurement endpoints, evidence quality and acceptance checks.

### Fixed

- Keep ground-level walls clear of roads and sidewalks and check the onward turn before entering a short pedestrian link.
- Prefer the marked route to the opposite pavement at the southern roundabout, retaining alternate turns when blocked.
- Install the pinned WebKit reference with its own frozen lockfile so removing unused libraries from the current app does not break the comparison.
- Align the eastern storefronts with a continuous pavement and use the illustrated outlines for picking and collisions while retaining the source outlines for inspection.

- Mark both crossings on the southern boulevard, clear the waiting areas and keep pedestrian turns inside the painted strips at both ends of the median.

- Set the northern stripes back from the kiosk and connect both ends to the side crossings with tiled corner landings. Mark the two waiting areas between traffic streams.

- Restore bidirectional pedestrian traffic across the northern crossing under two-phase signals, separate the waiting areas and keep the four signal bases clear of the marked paths.

- Keep decorative poles and planters clear of traffic and existing street furniture. Align lamp arms with their posts and attach both ends of each wire.
- Align lane markings with vehicle paths even when estimated buildings are unavailable. Seat each parked tyre at its own pavement height and connect pedestrian approaches to the crossings before signal filtering.
- Label pedestrian crossings and sidewalks in both languages, and keep simulated vehicles off those paths.
- Align traffic and lane markings with mapped lane counts. Keep both crossings through the southern median clear.

- Align the four pedestrian crossings with the pinned OSM road nodes, clear the southern landings and keep the bank's straight window frames clear of its curved sign.

- Extend the northern crossing across all three carriageways in the illustrated scene and keep the lane markings clear of the zebra stripes.
- Remove extra lane markings on the one-way approaches and route motorbikes, bicycles and tricycles along the side roads while keeping the sidewalk connections open.
- Batch confidence colors by material and keep the individual picking meshes available for selection. Align the kiosk roof and the collision boundaries around the benches and timetables.
- Stop walkers and moving actors at visible infill and theatre walls, recover clear positions after layer changes and retain courtyard access.
- Keep motorcycle rides inside the playable area, wait for crossing vehicles without camera jumps, restore 4× timing and hide inactive ride controls on arrival.
- Preserve sideways motion when walkers slide past a wall corner.
- Accept walking keys immediately on entry and release them across focus changes. Stop opt-in tilt and clear its status when the ride ends or the user leaves it.
- Discard idle time after a drag or pause, trim route starts to package bounds and temporarily hide frozen vehicles blocking a ride under reduced motion.
- Keep movement, camera and ride controls clear of the time dock on narrow screens and show the arrival message in landscape.
- Anchor the illustrated Đại Quang entrance to its existing road segment so the marquee, dome and pick target survive missing infill.
