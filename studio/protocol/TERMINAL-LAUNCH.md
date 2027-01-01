# How a terminal tab starts and ends

Studio has two kinds of terminal tab. Both run on this Mac, in the person's own checkout of a repository. Neither runs in the isolated copy where a task's proposal is made.

| | A shell of the person's own | A command that a person approved |
| --- | --- | --- |
| Opens with | ⌃`, ⌃~, ⌘D or New terminal | **Run in terminal** on a flow's question |
| Runs | The login shell with `-l` | One program with literal words, without a shell |
| Starts in | The checkout, a folder in it, or the home folder | The checkout of the repository that the flow named |
| Variables | Everything that Studio has | The short list below |
| Startup files | Read in the checkout, as in any terminal | Read in `/`, only to learn PATH |

## Which checkout a tab is in

A tab stays in the folder that it opened in. The line above each terminal names the repository and the folder, such as `Orchard checkout on this Mac, not the proposal · ~/code/orchard`. When the task in view belongs to another repository, the line turns gold and says so: `Orchard checkout on this Mac · You are viewing Grove · ~/code/orchard`. In a split each terminal has its own line. The tooltip of a tab has the whole line.

## How an approved command finds its program

1. The person's login shell reads their startup files and prints PATH. It starts in `/`, so a hook that looks for a file in the current folder, such as direnv's, finds nothing that an agent wrote. It has no terminal and no input.
2. The answer is kept in memory for ten minutes. It is used again while the shell, its variables and every startup file that the shell reads by its own rules are unchanged.
3. Every start checks the folders of that PATH again for its own checkout. A folder or program whose path leads through the checkout is left out, also through a link that changed since. So is a script whose interpreter is missing or in the checkout.
4. A program that the kept answer does not find may be new. The startup files are read once more before the command is refused.

Startup files that lead through the checkout, as in a checkout of the person's dotfiles, are not read for commands in it. Those commands get the PATH of Studio itself.

An approved command and the startup files get these variables and no others: `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `SSH_AUTH_SOCK`, `__CF_USER_TEXT_ENCODING`, `ZDOTDIR`, the `XDG_` base folders, the proxy variables, `SSL_CERT_FILE` and `SSL_CERT_DIR`. Studio adds `PATH`, `PWD`, `TERM`, `COLORTERM` and `TERM_PROGRAM`. A variable that only a startup file exports does not reach the command.

## How a tab ends

Closing a tab never waits in the window. A thread of its own does the rest.

1. A command that is still starting is cancelled. Startup files that still run are killed together with what they started. A program that was just spawned is ended like a running one.
2. The program's process group gets a hangup.
3. After one second, whatever is left is killed. For an approved command that is its process group and every process below it at the time of the close. For a shell of the person's own it is the shell and the program in front, and only if the shell itself did not end.

A job that a person kept in their own shell with `nohup` or `disown` stays, as in any terminal.

## Limits

- A process that an approved command started and that had already left both its group and its parents, such as a daemon, is not found and stays.
- A command that ended by itself is over. What it left running on purpose is not looked for, also not when the tab closes later.
- Quitting Studio hangs up every terminal, but nothing remains to kill a program that ignores the hangup.
- A change in a file that a startup file names is seen after ten minutes, or at once when a program is missing.
- For a command in one checkout, a folder of another checkout on the person's PATH counts as their own tools.

## Check it

The tests run with the others. They fail if something is left behind, and never because a machine is slow.

```text
cargo test -p studio-terminal
cargo test -p studio-ui terminal
```

`crates/terminal/tests/launches.rs` starts and cancels 50 commands in a process of its own: during noisy startup files that left a program running, at any moment of a start, and while a program runs that never stops printing or ignores the hangup. Then it counts processes, threads and open files. To read its timings:

```text
cargo test --release -p studio-terminal --test launches -- --nocapture
```

The measurement of a start uses the real login shell and startup files of the person who runs it. It prints the first start and the 95th percentile of 50 later ones, and fails at 300 ms or more. It is never part of an ordinary run.

```text
cargo test --release -p studio-terminal --test launches -- --ignored --exact cached_start --nocapture
```

By hand, in the app:

1. Open a terminal in a task, then go to a task of another repository. The line above the terminal keeps its repository and folder and turns gold.
2. Install Release board, choose **Test checkout** and then **Run in terminal**. The line says that this is not the proposal.
3. Close that tab while it says "Starting command…". The window stays responsive, the flow's step fails, and `ps` shows no program of it a few seconds later.
