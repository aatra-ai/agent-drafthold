// The approval card at the top of the page can be tried. It is an example: it calls nothing.
const scene = document.querySelector(".scene");
const status = scene.querySelector(".result");
const mail = scene.querySelector(".mail");
const [decide, again] = scene.querySelectorAll(".acts");
const TEXT = {
  waiting: ["Waiting for you", ""],
  approved: ["Sent", "Approved. The email went out, once."],
  rejected: ["Rejected", "Rejected. Nothing was sent, and the agent knows."],
};

function show(state) {
  scene.dataset.state = state;
  [mail.textContent, status.textContent] = TEXT[state];
  decide.hidden = state !== "waiting";
  again.hidden = state === "waiting";
}

show("waiting");
for (const button of scene.querySelectorAll("[data-do]")) {
  button.addEventListener("click", () => {
    show(button.dataset.do);
    // The pressed button is gone now, so the keyboard goes to the one that took its place.
    (decide.hidden ? again : decide).querySelector("button").focus();
  });
}
