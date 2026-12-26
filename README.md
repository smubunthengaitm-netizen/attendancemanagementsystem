# E-Attendance Management

A small Node.js attendance management demo with staff, branch, team, and shift management; attendance reports; and branch tablet QR check-in.

## Run locally

Requirements: Node.js 18 or later.

```powershell
npm start
```

Open <http://localhost:3000>.

## Administrator login

Copy `.env.example` to `.env` and set a private username and password. Restart the server, then open <http://localhost:3000/login>. The dashboard and management APIs require the administrator session. Staff QR check-in remains available from the branch tablet. Do not commit `.env`.

## QR check-in setup

1. Add a branch in the Branch page.
2. Add or edit employees, assign each employee to the branch, and set a 4–8 digit PIN.
3. Open the branch's Tablet QR page on a device accessible to staff.
4. Staff scan the QR code, choose their name, enter their PIN, and optionally leave a comment.

The QR code expires and refreshes periodically. Staff must be assigned to the QR branch.

## Data files

The demo stores data in JSON files in the project directory. `staff.json` and `attendance.json` are ignored by Git to keep local staff information out of the repository. The server creates a demo staff file when it is missing. Back up operational data separately.
