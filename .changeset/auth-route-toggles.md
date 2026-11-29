---
'@dotpress/auth': minor
---

`authPlugin({ routes })` turns the authentication routes off one by one, to replace some of them with routes of the app: `routes: { login: false }` keeps `/refresh`, `/me`, `/restore` and `/logout`. `true` (default) and `false` work as before. The route names are typed by `AuthRouteName`.

`createAuth()` checks at startup that the data provider implements the methods the service calls, and names the missing ones.
