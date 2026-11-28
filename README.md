# Draw

Excalidraw with save files, live collaboration, Github OAuth, persistent libraries, and a built in Mermaid editor, for free. You can use it at draw.hariharprasad.com or self host it. 

## Self-hosting

1. Download the repo with `git pull https://github.com/HariharPrasadd/draw.git`.
2. Run `npm install` to install dependencies.
3. Login to Cloudflare with `npx wrangler login`.

4. Run `npx wrangler d1 create my-draw-db` and save the resultant `database_id`.
5. Run `npx wrangler r2 bucket create my-draw-files`

Open wrangler.jsonc and make these changes: 

6. Change `name` to a new name for your Worker.
7. Change `database_name` to `my-draw-db`.
8. Change `database_id` to the ID from step 4.
9. Change `bucket_name` to `my-draw-files`.
10. Change the routes pattern to your domain, for example `draw.example.com`.

Now you make the Github sign-in app: 

11. On GitHub, go to Settings → Developer settings → OAuth Apps → New OAuth App.
12. Set the Homepage URL to https://draw.example.com (modified according to your domain).
13. Set Authorization callback URL to https://draw.example.com/api/auth/github/callback (modified according to your domain). 
14. Click Register application.
15. Copy the Client ID. Put it in GITHUB_CLIENT_ID in wrangler.jsonc.
16. Click Generate a new client secret and copy it or save the generated secret in a temporary text file.

17. Run `npx wrangler secret put GITHUB_CLIENT_SECRET`, and paste the client secret from the previous step.

18. To make the database tables, type `npm run db:migrate:remote`. If the command asks you to continue, type `y`.

To deploy it: 

19. Type `npm run deploy`.
20. Wait 1 to 5 minutes for Cloudflare to set up the domain and its certificate.
21. Open https://draw.example.com (or whatever the domain you deployed to is).
22. Sign in with GitHub. If the sign-in is good, the steps are complete!

Optional settings: 

1. To stop new users from signing up, set `SIGNUPS_OPEN` to "false", then type npm run deploy again.
2. To change the drawing or storage limits, change the MAX_... values, then type npm run deploy again.
3. To keep your repo up to date with changes, type `git pull`, then `npm run db:migrate:remote`, then `npm run deploy`.

Have fun!
