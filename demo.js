// Authentic package usage. Run with lumine/script/demo.js; fixtures stay in demo/.
module.exports = {
  version: 1,
  dependencies: [],
  viewport: { width: 1100, height: 720 },
  async before() {},
  async prepare({ state, open, fixture }) {
    const fs = require("node:fs");
    fs.writeFileSync(fixture("signal-samples.json"), "[0.2, 0.8, -0.5, 1.0, 0.4]\n");
    state.editor = await open("signal.js");
    state.editor.setText(state.editor.getText().replace("smooth(3)", "smooth(4)"));
    await state.editor.save();
  },
  scenes: [
    {
      id: "scene-1",
      file: "demo.png",
      caption: "Find a project file by name.",
      timeout: 60000,
      async run({ command, state }) {
        await command("fuzzy-files:toggle", state.editor.getElement());
        document.querySelector(".fuzzy-files lumine-text-editor[mini]").getModel().setText("sig");
      },
      ready() {
        return Boolean(
          document.querySelector(".fuzzy-files .primary-text.status-modified .character-match") &&
          document.querySelector(".fuzzy-files .primary-text.status-added .character-match"),
        );
      },
    },
  ],
  async cleanup() {},
};
