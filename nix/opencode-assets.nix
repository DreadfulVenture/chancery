# The agent guidance assets as one package — agents, commands, the working
# rules as OpenCode instruction files and as Cursor rules, and the skills
# both clients take — so a deployment takes a real artifact dependency
# instead of reaching into this repo's tree. The assets come from the writs
# tree (writs/skills, writs/agents, writs/commands, writs/instructions) and
# the memory contract; the director agent is the one exception —
# it ships from the director package (coordinate/director), so the director
# product owns its agent (PRJ-453).
#
# Plan-mode permissions are NOT packaged here: they are published as nix
# data via the flake's opencodeConfig export, which deployments overlay
# onto their own config.
#
# Skills ship as one full tree per client (share/skills.cursor,
# share/skills.opencode) rather than one shared tree: split skills are
# composed per client by splicing the client's block over the marker in
# SKILL.md, so each client loads a complete document with nothing to route
# on at run time. The splice is plain replaceStrings rather than
# substituteAll on purpose — the skills carry shell snippets full of
# $variables that a substitute-style step would eat.
{
  lib,
  pkgs,
  runCommand,
  writeText,
}:

let
  # The agenix-secrets skill ships only this SKILL.md plus the built
  # helper: the helper's python source, tests, and README live in the
  # helper's package directory (tool/agenix-secrets/), and the binary the
  # skill's examples invoke is derived from that source there.
  ageEnvSecretHelper = pkgs.callPackage ../tool/agenix-secrets/package.nix { };

  clients = [
    "cursor"
    "opencode"
  ];

  root = ../writs/skills;

  skillNames = lib.attrNames (
    lib.filterAttrs (_: entryType: entryType == "directory") (builtins.readDir root)
  );

  # review-pr predates the generic split form and keeps its own marker/name.
  reviewPrFor =
    host:
    writeText "review-pr-${host}-SKILL.md" (
      lib.replaceStrings [ "@workspaceSetup@" ] [ (builtins.readFile (root + "/review-pr/${host}.md")) ] (
        builtins.readFile (root + "/review-pr/SKILL.md")
      )
    );

  hasClientBlockSplit =
    name:
    builtins.pathExists (root + "/${name}/cursor.md")
    && builtins.pathExists (root + "/${name}/opencode.md")
    && lib.hasInfix "@clientBlock@" (builtins.readFile (root + "/${name}/SKILL.md"));

  composedClientBlock =
    name: host:
    writeText "skill-${name}-${host}-SKILL.md" (
      lib.replaceStrings
        [ "@clientBlock@" ]
        [ (lib.removeSuffix "\n" (builtins.readFile (root + "/${name}/${host}.md"))) ]
        (builtins.readFile (root + "/${name}/SKILL.md"))
    );

  installForHost =
    host:
    let
      clientBlockSkills = lib.filter hasClientBlockSplit skillNames;
    in
    ''
      mkdir -p "$out/share/skills.${host}"
      cp -R ${root}/. "$out/share/skills.${host}/"
      chmod -R u+w "$out/share/skills.${host}"
      cp ${reviewPrFor host} "$out/share/skills.${host}/review-pr/SKILL.md"
      # review-pr splices above through its own marker; its fragments strip
      # from the shipped tree like the generic split's do below.
      rm "$out/share/skills.${host}/review-pr/cursor.md" \
        "$out/share/skills.${host}/review-pr/opencode.md"
      # The humanizer's SKILL.md directs the agent to read the house writing
      # source (writing.md) as the first act of its assessment, so the full
      # text ships beside SKILL.md and the writing rules exist twice on a
      # deployed host — on purpose. The rules dir copy is ambient context,
      # loaded every session, and ambient does not survive the skill's own
      # checklist; a consumer may also ship the skills package without the
      # rules wiring at all. Single source stays at
      # writs/instructions/writing.md: both copies are build-time artifacts
      # of it and cannot drift.
      cp ${../writs/instructions/writing.md} "$out/share/skills.${host}/humanizer/writing.md"
      # The agenix-secrets helper: the skill tree carries only SKILL.md,
      # so the bin directory does not exist until this copy creates it.
      mkdir -p "$out/share/skills.${host}/agenix-secrets/bin"
      cp ${ageEnvSecretHelper}/bin/age-env-secret "$out/share/skills.${host}/agenix-secrets/bin/age-env-secret"
    ''
    + lib.concatStrings (
      map (name: ''
        cp ${composedClientBlock name host} "$out/share/skills.${host}/${name}/SKILL.md"
        rm "$out/share/skills.${host}/${name}/cursor.md" "$out/share/skills.${host}/${name}/opencode.md"
      '') clientBlockSkills
    );

  # Named one by one: writs/instructions also holds NOTICE.md, which must
  # never load as an instruction.
  ruleNames = [
    "writing"
    "delivery"
    "code"
    "comments"
    "communication"
    "review"
  ];

  # The frontmatter belongs to Cursor and the bodies to the shipped rules, so
  # the rules stay plain markdown in the repo and are wrapped here.
  cursorRule =
    file: name: description:
    writeText name ''
      ---
      description: ${description}
      alwaysApply: true
      ---

      ${builtins.readFile file}
    '';

  cursorRules = [
    (cursorRule ../memory/store/instructions/memory.md "memory.mdc"
      "How the memory tools work and when to use them"
    )
    (cursorRule ../writs/instructions/writing.md "writing.mdc" "The writing rule for agent prose")
  ];
in
runCommand "memory-store-opencode"
  {
    meta = {
      description = "Agent guidance assets (agents, commands, skills, rules)";
      platforms = lib.platforms.all;
    };
  }
  (
    ''
      mkdir -p "$out/share/opencode/agents" "$out/share/opencode/commands" \
        "$out/share/opencode/rules" "$out/share/cursor/rules"
      cp ${../writs/agents}/*.md "$out/share/opencode/agents/"
      cp ${../writs/commands}/*.md "$out/share/opencode/commands/"
      cp ${../writs/commands}/wt ${../writs/commands}/wt-done "$out/share/opencode/commands/"
    ''
    + lib.concatStrings (
      map (name: ''
        cp ${../writs/instructions + "/${name}.md"} "$out/share/opencode/rules/${name}.md"
      '') ruleNames
    )
    + lib.concatStrings (
      map (rule: ''
        cp ${rule} "$out/share/cursor/rules/${rule.name}"
      '') cursorRules
    )
    + lib.concatStrings (map installForHost clients)
  )
