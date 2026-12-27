/**
 * The complete workflows for each profession: a start, linked stages, exceptions and an end.
 *
 * Fields marked `human` are decisions, verified facts or professional judgement. Autolink can
 * draft everything else, but never those. Tool links may use {contact}, {deal} and {client};
 * a tool whose record is not linked yet is hidden. `~field` is replaced by the app with what is
 * currently typed in that field.
 */
import type { FieldOption, WorkflowField, WorkflowTemplate } from "./workflow.model";

const options = (...items: [string, string][]): FieldOption[] => items.map(([value, label]) => ({ value, label }));
const text = (key: string, label: string, extra: Partial<WorkflowField> = {}): WorkflowField => ({ key, label, kind: "text", ...extra });
const long = (key: string, label: string, extra: Partial<WorkflowField> = {}): WorkflowField => ({ key, label, kind: "long", ...extra });
const number = (key: string, label: string, extra: Partial<WorkflowField> = {}): WorkflowField => ({ key, label, kind: "number", min: 0, human: true, ...extra });
const date = (key: string, label: string, extra: Partial<WorkflowField> = {}): WorkflowField => ({ key, label, kind: "date", human: true, ...extra });
const choice = (key: string, label: string, items: FieldOption[], extra: Partial<WorkflowField> = {}): WorkflowField => ({ key, label, kind: "choice", options: items, ...extra });
const decide = (key: string, label: string, items: FieldOption[]): WorkflowField => choice(key, label, items, { required: true, human: true });
const checks = (key: string, label: string, items: FieldOption[], extra: Partial<WorkflowField> = {}): WorkflowField => ({ key, label, kind: "checklist", options: items, human: true, ...extra });
/** Every entry must be ticked. */
const gate = (key: string, label: string, items: FieldOption[]): WorkflowField => checks(key, label, items, { required: true, mustInclude: items.map((item) => item.value) });

const PRIORITY = options(["low", "Low"], ["medium", "Medium"], ["high", "High"], ["urgent", "Urgent"]);

// --- Marketing & Sales -------------------------------------------------------------------------

const CAMPAIGN: WorkflowTemplate = {
  id: "campaign", persona: "sales", name: "Run a campaign", icon: "megaphone-outline",
  summary: "Create demand: objective, audience, content, launch, leads and results.",
  startsWith: "A business objective", endsWith: "A results report and the next experiment", outcome: "Campaign reported",
  stages: [
    { id: "objective", title: "Objective", purpose: "Decide what this campaign has to achieve.", exit: "A product, an audience and a number you can check later.",
      draft: "Turn the objective into a specific offer and target market. Do not invent prices, budgets or claims.",
      fields: [
        text("product", "Product or service", { required: true }), text("market", "Target market", { required: true }), long("offer", "Offer", { help: "What they get and why now." }),
        choice("metric", "Success is measured by", options(["qualified_leads", "Qualified leads"], ["attributed_leads", "New leads"], ["sales_opportunities", "Sales opportunities"], ["closed_won_deals", "Deals won"]), { required: true, human: true }),
        number("target", "Target number", { required: true, min: 1, max: 1_000_000_000 }), number("budget", "Budget", { help: "Leave blank if there is none." }), date("start", "Start date"), date("end", "End date"),
      ] },
    { id: "audience", title: "Audience", purpose: "Describe the ideal customer and what they need.", exit: "Someone else could use your criteria to pick the right people.",
      draft: "Draft an ideal customer profile, their needs and clear qualification criteria from the objective. State assumptions as assumptions. Do not name competitors unless they are supplied.",
      fields: [long("segment", "Ideal customer", { required: true }), long("needs", "Needs and triggers", { required: true }), long("criteria", "What makes a lead qualified", { required: true }), long("competitors", "Alternatives they compare you with"), long("evidence", "Evidence and sources", { human: true, help: "Links, interviews or data behind this." })],
      tools: [{ label: "Research plans", detail: "Build a reviewed shortlist", href: "/(work)/marketing-research-plans" }] },
    { id: "strategy", title: "Strategy", purpose: "Agree the message, channels and plan.", exit: "You approve the brief. Interlink then creates the campaign.", approval: true,
      draft: "Draft one core message and a dated content plan that fits the audience and offer.",
      fields: [long("message", "Core message", { required: true }), checks("channels", "Channels", options(["email", "Email"], ["linkedin", "LinkedIn"], ["facebook", "Facebook"], ["instagram", "Instagram"], ["event", "Event"], ["landing_page", "Landing page"], ["ad", "Ads"], ["other", "Other"]), { required: true }), long("plan", "Content plan and dates", { required: true })] },
    { id: "content", title: "Content", purpose: "Prepare the emails and posts people will see.", exit: "You approve the exact copy.", approval: true, anyOf: ["email_body", "social"],
      draft: "Write a short campaign email and matching social copy from the approved message. No invented results, discounts, testimonials or deadlines.",
      fields: [text("email_subject", "Email subject"), long("email_body", "Email copy"), long("social", "Social copy"), text("variant", "Alternative subject to test", { help: "Change one thing at a time so the result means something." }), gate("checks", "Before approval", options(["accurate", "Claims are accurate"], ["sender", "Sender identity is clear"], ["optout", "Marketing email includes an opt-out"]))],
      tools: [{ label: "Campaign draft", detail: "Edit the email in Campaigns", href: "/(work)/campaigns" }, { label: "Content calendar", detail: "Create and approve posts", href: "/(work)/marketing-calendar" }] },
    { id: "launch", title: "Launch", purpose: "Schedule approved work in the connected apps.", exit: "Everything is live or scheduled and you have checked it with the provider.",
      fields: [gate("ready", "Launch checks", options(["audience", "Only people who gave permission are included"], ["links", "Tracked links are in place"], ["confirmed", "Provider shows it live or scheduled"])), long("notes", "What went out, where and when", { required: true, human: true })],
      tools: [{ label: "Campaigns", detail: "Mailchimp draft, checklist and schedule", href: "/(work)/campaigns" }, { label: "Content calendar", detail: "Publish or schedule posts", href: "/(work)/marketing-calendar" }, { label: "Events & creators", detail: "Deliverables, dates and cost", href: "/(work)/marketing-activations" }] },
    { id: "leads", title: "Leads", purpose: "Review who responded and start a deal for the good ones.", exit: "Every new lead has a next step or a reason not to have one.",
      fields: [number("new_leads", "New leads reviewed", { required: true }), number("qualified", "Qualified", { required: true }), long("notes", "What good leads have in common", { human: true })],
      tools: [{ label: "Contacts", detail: "People captured so far", href: "/(work)/contacts" }, { label: "Follow-ups", detail: "Priority queue", href: "/(work)/marketing-followups" }] },
    { id: "report", title: "Results", purpose: "Compare the outcome with the target and decide what to change.", exit: "A recorded result and one change for next time.",
      draft: "Summarise only the recorded results against the target. Suggest one testable change. Never estimate missing numbers.",
      fields: [number("actual", "Actual result", { required: true, help: "The same measure you chose at the start." }), decide("result", "Target reached?", options(["reached", "Reached"], ["partly", "Partly"], ["missed", "Missed"])), long("worked", "What worked", { required: true }), long("change", "What to change next", { required: true })],
      route: { field: "result", to: { reached: { to: "close", outcome: "Target reached" }, partly: { to: "close", outcome: "Target partly reached" }, missed: { to: "close", outcome: "Target missed" } } },
      tools: [{ label: "Performance", detail: "Leads, revenue and provider results", href: "/(work)/marketing-performance" }] },
  ],
  handoffs: [
    { id: "deal", label: "Win a customer", detail: "Start a deal for a lead from this campaign", persona: "sales", template: "deal" },
    { id: "again", label: "Next campaign", detail: "Carry what you learned forward", persona: "sales", template: "campaign" },
  ],
};

const DEAL: WorkflowTemplate = {
  id: "deal", persona: "sales", name: "Win a customer", icon: "people-outline", startRecord: "sales_contact",
  summary: "Move one prospect from first contact to a signed deal and a clean handover.",
  startsWith: "A person or an inquiry", endsWith: "Won and handed over, lost with a reason, or back to nurturing", outcome: "Customer won and handed over",
  stages: [
    { id: "prospect", title: "Prospect", purpose: "Record who they are and why you are talking.", exit: "A name and a real reason to talk. Interlink links an existing contact with the same email instead of making a copy.",
      fields: [text("name", "Name", { required: true, human: true }), text("email", "Email", { human: true }), text("company", "Company", { human: true }), choice("source", "Came from", options(["inbound", "Inbound inquiry"], ["campaign", "Campaign"], ["referral", "Referral"], ["event", "Event"], ["crm", "CRM"], ["research", "Research"]), { required: true, human: true }), long("reason", "Why they might buy", { required: true })],
      tools: [{ label: "Find prospects", detail: "Search HubSpot or Salesforce", href: "/(work)/marketing-leads" }] },
    { id: "qualify", title: "Qualify", purpose: "Decide whether this is worth pursuing now.", exit: "Qualified creates a deal. Not yet goes back to nurturing. Not a fit closes with a reason.",
      fields: [choice("fit", "Fit with your ideal customer", options(["strong", "Strong"], ["partial", "Partial"], ["poor", "Poor"]), { required: true, human: true }), choice("interest", "Interest shown", options(["active", "Asked or replied"], ["some", "Some engagement"], ["none", "None yet"]), { required: true, human: true }), long("need", "Confirmed need"), text("timeline", "Timing"), number("value", "Expected value"), text("currency", "Currency", { human: true, help: "Three letters, such as USD or BDT." }), decide("decision", "Decision", options(["qualified", "Qualified"], ["nurture", "Not yet, keep nurturing"], ["disqualified", "Not a fit"])), long("reason", "Reason", { requiredWhen: { field: "decision", in: ["nurture", "disqualified"] }, human: true })],
      route: { field: "decision", to: { qualified: { to: "next" }, nurture: { to: "close", outcome: "Returned to nurturing" }, disqualified: { to: "close", outcome: "Not a fit" } } } },
    { id: "engage", title: "Engage", purpose: "Reach out, then record how they answered.", exit: "A real reply or a finished follow-up limit. Opt-outs are blocked from future marketing.",
      draft: "Write a brief personal message based on the recorded reason and need. Ask for one clear next step. No invented familiarity or claims.",
      fields: [long("message", "Message", { required: true }), number("limit", "Follow-ups before you stop", { max: 3 }), decide("reply", "What happened?", options(["meeting", "Meeting booked"], ["interested", "Interested"], ["question", "Asked a question or objected"], ["later", "Not now"], ["none", "No reply after the limit"], ["opt_out", "Asked not to be contacted"])), long("reply_notes", "What they said", { requiredWhen: { field: "reply", in: ["interested", "question", "later"] }, human: true })],
      route: { field: "reply", to: { meeting: { to: "next" }, interested: { to: "next" }, question: { to: "next" }, later: { to: "close", outcome: "Returned to nurturing" }, none: { to: "close", outcome: "No reply" }, opt_out: { to: "close", outcome: "Opted out" } } },
      tools: [{ label: "Write & send email", detail: "Opens with this contact and message", href: "/(work)/marketing-email?contactId={contact}&body=~message" }, { label: "Automatic follow-ups", detail: "Up to three, stops on reply", href: "/(work)/marketing-sequences" }, { label: "Read replies", detail: "Work mailbox", href: "/(work)/mails" }] },
    { id: "discovery", title: "Discovery", purpose: "Understand the problem before proposing anything.", exit: "You can state the need, the decision makers and the agreed next step.",
      draft: "From the recorded facts, draft discovery questions into the needs field, clearly marked as questions. If meeting notes exist, summarise needs, objections and next steps from them only.",
      fields: [long("notes", "Meeting notes", { human: true, required: true }), long("needs", "Needs", { required: true }), long("objections", "Objections and risks"), text("deciders", "Who decides", { human: true }), long("next_step", "Agreed next step", { required: true })],
      tools: [{ label: "Contact timeline", detail: "Everything so far with this person", href: "/(work)/contact/{contact}" }] },
    { id: "proposal", title: "Proposal", purpose: "Put scope and price in writing.", exit: "You approve the exact scope and price.", approval: true,
      draft: "Draft the scope from the confirmed needs. Leave price and terms for the professional.",
      fields: [long("scope", "Scope and deliverables", { required: true }), text("price", "Price and currency", { required: true, human: true }), long("terms", "Payment, dates and exclusions", { required: true, human: true })],
      tools: [{ label: "Open the deal", detail: "Value, stage and contract", href: "/(work)/deal/{deal}" }] },
    { id: "decision", title: "Close", purpose: "Record the decision with evidence.", exit: "Won needs a signed agreement or written acceptance. Lost needs a reason.", approval: true,
      fields: [decide("outcome", "Outcome", options(["won", "Won"], ["lost", "Lost"], ["deferred", "Postponed"])), text("evidence", "Signed agreement or written acceptance", { requiredWhen: { field: "outcome", in: ["won"] }, human: true }), long("reason", "Reason", { requiredWhen: { field: "outcome", in: ["lost", "deferred"] }, human: true })],
      route: { field: "outcome", to: { won: { to: "next" }, lost: { to: "close", outcome: "Lost" }, deferred: { to: "close", outcome: "Postponed" } } },
      tools: [{ label: "Contracts & signatures", detail: "Prepare and track DocuSign", href: "/(work)/marketing-agreements" }, { label: "Open the deal", detail: "Value, stage and contract", href: "/(work)/deal/{deal}" }] },
    { id: "handover", title: "Handover", purpose: "Give the delivery team everything they need.", exit: "Scope, contact and first date are agreed with whoever takes over.",
      draft: "Summarise the agreed scope, promises and open questions for the team taking over. Use only recorded facts.",
      fields: [long("summary", "What was agreed", { required: true }), text("owner", "Who takes over", { required: true, human: true }), date("first_date", "First delivery date"), gate("ready", "Before you finish", options(["scope", "Agreed scope is attached or written above"], ["contact", "Customer knows who to contact"]))] },
  ],
  handoffs: [{ id: "onboard", label: "Onboard this customer", detail: "Start customer onboarding in Support & Operations", persona: "customer_support", template: "onboarding" }],
};

// --- Product Manager ---------------------------------------------------------------------------

const INITIATIVE: WorkflowTemplate = {
  id: "initiative", persona: "product_manager", name: "Deliver a product improvement", icon: "bulb-outline",
  summary: "From customer evidence to a released feature with a measured result.",
  startsWith: "A request, problem or idea", endsWith: "A measured outcome and a decision about what is next", outcome: "Outcome measured",
  stages: [
    { id: "intake", title: "Request", purpose: "Capture what was asked and why it matters.", exit: "An owner and a goal it supports.",
      fields: [long("request", "Request or idea", { required: true, human: true }), text("goal", "Goal it supports", { required: true }), text("owner", "Owner", { required: true, human: true })] },
    { id: "evidence", title: "Evidence", purpose: "Collect what customers actually say and do.", exit: "At least one real source, not just an opinion.",
      draft: "Group the supplied feedback into themes and list what is still unknown. Never invent customers, quotes or numbers.",
      fields: [long("feedback", "Customer feedback and usage data", { required: true, human: true, help: "Tickets, interviews, surveys or analytics. Include links." }), long("themes", "Themes"), long("gaps", "What is still unknown")] },
    { id: "problem", title: "Problem", purpose: "Agree on the problem before any solution.", exit: "Validated, or sent back for more evidence, or closed.",
      draft: "Write one problem statement: who, what they are trying to do, what gets in the way, and the evidence for it.",
      fields: [long("statement", "Problem statement", { required: true }), long("alternatives", "How people solve it today, and competitors"), decide("decision", "Is the problem real?", options(["validated", "Validated"], ["more", "Need more evidence"], ["reject", "Not worth solving"])), long("reason", "Reason", { requiredWhen: { field: "decision", in: ["more", "reject"] }, human: true })],
      route: { field: "decision", to: { validated: { to: "next" }, more: { to: "evidence" }, reject: { to: "close", outcome: "Not worth solving" } } } },
    { id: "prioritise", title: "Prioritise", purpose: "Compare it with everything else you could do.", exit: "A score you can explain and a decision.",
      fields: [number("reach", "Reach", { required: true, help: "People affected per quarter." }), choice("impact", "Impact on each person", options(["3", "Massive"], ["2", "High"], ["1", "Medium"], ["0.5", "Low"], ["0.25", "Minimal"]), { required: true, human: true }), number("confidence", "Confidence, %", { required: true, max: 100 }), number("effort", "Effort, person-months", { required: true, min: 0.1 }), decide("decision", "Decision", options(["go", "Put it on the roadmap"], ["park", "Not now"])), long("reason", "Reason", { requiredWhen: { field: "decision", in: ["park"] }, human: true })],
      route: { field: "decision", to: { go: { to: "next" }, park: { to: "close", outcome: "Parked with a reason" } } } },
    { id: "roadmap", title: "Roadmap", purpose: "Place it in time and name what it depends on.", exit: "A target date everyone understands is tentative.",
      fields: [date("target", "Target date", { required: true }), long("milestones", "Milestones", { required: true }), long("dependencies", "Dependencies")] },
    { id: "requirements", title: "Requirements", purpose: "Write what will be built and how you will know it works.", exit: "You approve the PRD. Reopening it means the backlog is reviewed again.", approval: true,
      draft: "Draft a concise PRD from the validated problem: requirements, acceptance criteria that can be tested and what is out of scope. Do not set targets or numbers.",
      fields: [long("requirements", "Requirements", { required: true }), long("acceptance", "Acceptance criteria", { required: true }), text("metric", "Success metric", { required: true, human: true, help: "Today's number and the number you want." }), long("out_of_scope", "Out of scope", { required: true })] },
    { id: "backlog", title: "Backlog", purpose: "Split the approved requirements into work.", exit: "Stories exist in your tracker and trace back to the PRD.", approval: true,
      draft: "Split the approved requirements into small user stories, one per line, each with its acceptance check. Add nothing that is not in the PRD.",
      fields: [long("stories", "Stories, one per line", { required: true }), text("tracker", "Tracker link or issue keys", { required: true, human: true })],
      tools: [{ label: "Jira, GitHub & PRD tools", detail: "Turn a PRD into tickets", href: "/(work)/work-records" }] },
    { id: "delivery", title: "Delivery", purpose: "Track progress, blockers and scope.", exit: "Work is complete. A real scope change goes back to requirements.",
      fields: [long("progress", "Progress and blockers", { required: true, human: true }), long("risks", "Risks"), decide("status", "Where is it?", options(["built", "Built, ready to test"], ["scope", "Scope has changed"], ["stopped", "Stopped"])), long("change", "What changed and its impact", { requiredWhen: { field: "status", in: ["scope", "stopped"] }, human: true })],
      route: { field: "status", to: { built: { to: "next" }, scope: { to: "requirements" }, stopped: { to: "close", outcome: "Stopped" } } },
      tools: [{ label: "Delivery status", detail: "GitHub and Jira in one place", href: "/(work)/work-records" }] },
    { id: "release", title: "Release", purpose: "Check it is safe to ship, then ship it.", exit: "Deployed to customers. A merged pull request alone does not count.", approval: true,
      fields: [decide("result", "Release decision", options(["released", "Released to customers"], ["failed", "Failed checks, back to delivery"])), checks("checks", "Release checks", options(["acceptance", "Acceptance criteria passed"], ["defects", "No unresolved critical defects"], ["deployed", "Deployment confirmed in production"], ["rollback", "Rollback plan ready"]), { requiredWhen: { field: "result", in: ["released"] }, mustInclude: ["acceptance", "defects", "deployed", "rollback"] }), long("evidence", "QA evidence or what failed", { required: true, human: true }), date("released_on", "Release date", { requiredWhen: { field: "result", in: ["released"] } })],
      route: { field: "result", to: { released: { to: "next" }, failed: { to: "delivery" } } } },
    { id: "announce", title: "Announce", purpose: "Tell customers and teams what changed.", exit: "You approve the exact release note.", approval: true,
      draft: "Write a short customer release note about what changed and who it helps. Describe only released behaviour.",
      fields: [long("note", "Release note", { required: true }), text("audience", "Who should know", { required: true })],
      tools: [{ label: "Draft from merged work", detail: "Release notes from GitHub", href: "/(work)/work-records" }] },
    { id: "measure", title: "Measure", purpose: "Check whether it solved the problem.", exit: "The success metric has a real number next to it.",
      fields: [text("result", "Measured result", { required: true, human: true, help: "Same metric as the PRD, with the date range." }), long("adoption", "Adoption and feedback", { human: true }), decide("verdict", "Verdict", options(["success", "It worked"], ["mixed", "Partly worked"], ["failed", "It did not work"])), long("learning", "What you learned", { required: true })],
      draft: "Write what was learned using only the recorded result and the original success metric.",
      route: { field: "verdict", to: { success: { to: "close", outcome: "Problem solved" }, mixed: { to: "close", outcome: "Partly solved" }, failed: { to: "close", outcome: "Did not solve the problem" } } } },
  ],
  handoffs: [
    { id: "launch", label: "Launch campaign", detail: "Give Marketing & Sales the release", persona: "sales", template: "campaign" },
    { id: "improve", label: "Follow-up improvement", detail: "Start the next iteration", persona: "product_manager", template: "initiative" },
  ],
};

const DEFECT: WorkflowTemplate = {
  id: "defect", persona: "product_manager", name: "Handle a critical defect", icon: "warning-outline",
  summary: "Interrupt the plan only when the impact justifies it, and prove the fix.",
  startsWith: "A serious bug report", endsWith: "A verified fix and one thing to prevent it", outcome: "Fix verified",
  stages: [
    { id: "report", title: "Report", purpose: "Write down what is broken.", exit: "Someone else could reproduce it.",
      fields: [long("defect", "What happens", { required: true, human: true }), long("steps", "Steps to reproduce", { required: true, human: true }), text("affected", "Who is affected", { required: true, human: true })] },
    { id: "assess", title: "Assess", purpose: "Decide if it interrupts the sprint.", exit: "A severity you stand behind.",
      fields: [decide("decision", "Decision", options(["interrupt", "Fix now"], ["plan", "Schedule normally"])), choice("severity", "Severity", PRIORITY, { required: true, human: true }), long("reason", "Why", { required: true, human: true })],
      route: { field: "decision", to: { interrupt: { to: "next" }, plan: { to: "close", outcome: "Scheduled normally" } } } },
    { id: "fix", title: "Fix", purpose: "Assign it and keep people informed.", exit: "A named owner and a tracked issue.",
      draft: "Draft a short factual update for the team: impact, current status and next update time. No promised fix time.",
      fields: [text("owner", "Owner", { required: true, human: true, help: "Ask them. Workload counts alone are not a reason to assign." }), text("issue", "Issue key or link", { required: true, human: true }), long("update", "Team update")],
      tools: [{ label: "Create a ticket", detail: "Jira or GitHub", href: "/(work)/work-records" }] },
    { id: "verify", title: "Verify", purpose: "Prove the fix in production.", exit: "Deployed and tested against the original steps.",
      fields: [decide("result", "Result", options(["fixed", "Fixed"], ["still", "Still broken"])), checks("checks", "Fix checks", options(["deployed", "Fix is deployed"], ["retested", "Original steps no longer fail"]), { requiredWhen: { field: "result", in: ["fixed"] }, mustInclude: ["deployed", "retested"] }), long("evidence", "Evidence", { required: true, human: true })],
      route: { field: "result", to: { fixed: { to: "next" }, still: { to: "fix" } } } },
    { id: "prevent", title: "Prevent", purpose: "Stop it happening again.", exit: "One owned action.",
      fields: [long("cause", "Root cause", { required: true, human: true }), long("action", "Preventive action and owner", { required: true, human: true })] },
  ],
  handoffs: [{ id: "tell", label: "Tell the customer", detail: "Support sends an approved update", persona: "customer_support", template: "case" }],
};

// --- Customer Support & Operations -------------------------------------------------------------

const CASE: WorkflowTemplate = {
  id: "case", persona: "customer_support", name: "Resolve a customer case", icon: "chatbubbles-outline", startRecord: "support_ticket",
  summary: "One ticket from first message to a confirmed solution.",
  startsWith: "A customer message", endsWith: "A confirmed solution and any lesson passed on", outcome: "Case closed",
  stages: [
    { id: "intake", title: "Intake", purpose: "Record the request once.", exit: "One ticket with a customer and a clear description.",
      fields: [text("subject", "Subject", { required: true, human: true }), long("details", "What the customer said", { required: true, human: true }), text("customer", "Customer", { human: true }), text("email", "Customer email", { human: true })] },
    { id: "classify", title: "Classify", purpose: "Set the type, urgency and owner.", exit: "Priority sets the response deadline.",
      draft: "Suggest a category and priority from the reported symptoms. If impact is unknown, keep medium and say why in the note.",
      fields: [text("category", "Category", { required: true }), choice("priority", "Priority", PRIORITY, { required: true }), text("owner", "Owner", { required: true, human: true }), long("impact", "Customer impact")] },
    { id: "investigate", title: "Investigate", purpose: "Find out what is really happening.", exit: "A finding based on evidence.",
      draft: "List likely checks and what each would prove, based only on the reported symptoms. Label them as checks, not findings.",
      fields: [long("checks", "Checks to run"), long("findings", "What you found", { required: true, human: true }), text("article", "Help article or procedure used", { human: true })],
      tools: [{ label: "Customer mail", detail: "Earlier messages", href: "/(work)/mails" }] },
    { id: "respond", title: "Respond", purpose: "Tell the customer what you know.", exit: "You approve the exact reply and it reaches the customer.", approval: true,
      email: { body: "reply", sent: { field: "sent", value: "sent" }, to: ["intake", "email"], subject: ["intake", "subject"] },
      draft: "Write a helpful, plain reply based on the findings. Do not promise refunds, dates or fixes that are not recorded.",
      fields: [long("reply", "Reply to the customer", { required: true }), gate("sent", "Before you continue", options(["sent", "The customer has this reply"]))],
      tools: [{ label: "Customer mail", detail: "Earlier messages", href: "/(work)/mails" }] },
    { id: "resolve", title: "Resolve", purpose: "Fix it or pass it to the right team.", exit: "Solved with evidence, or escalated.",
      fields: [decide("result", "Where are we?", options(["solved", "Solved"], ["escalate", "Needs another team"])), long("solution", "Solution and evidence", { requiredWhen: { field: "result", in: ["solved"] }, human: true }), long("blocker", "Why another team is needed", { requiredWhen: { field: "result", in: ["escalate"] }, human: true })],
      route: { field: "result", to: { solved: { to: "next" }, escalate: { to: "escalate" } } } },
    { id: "escalate", title: "Escalation", detour: true, purpose: "Hand over with full context and stay accountable.", exit: "The other team's answer is recorded here.",
      draft: "Write an escalation brief: impact, evidence, what was tried and the exact question for the other team.",
      fields: [long("brief", "Escalation brief", { required: true }), text("team", "Team and person", { required: true, human: true }), text("reference", "Issue key or link", { required: true, human: true }), long("answer", "Their answer and evidence", { required: true, human: true })] },
    { id: "confirm", title: "Confirm", purpose: "Check the customer agrees it is solved.", exit: "Confirmed, or closed under your written policy. Not solved goes back to investigating.",
      fields: [decide("confirmed", "Customer says", options(["yes", "Solved"], ["policy", "No answer, closed by policy"], ["no", "Not solved"])), text("policy", "Policy used", { requiredWhen: { field: "confirmed", in: ["policy"] }, human: true }), long("notes", "What they said", { requiredWhen: { field: "confirmed", in: ["no"] }, human: true })],
      route: { field: "confirmed", to: { yes: { to: "next" }, policy: { to: "next" }, no: { to: "investigate" } } } },
    { id: "learn", title: "Close & learn", purpose: "Record satisfaction and stop repeats.", exit: "You know whether this will happen again.",
      fields: [choice("csat", "Customer rating", options(["5", "5, very satisfied"], ["4", "4"], ["3", "3"], ["2", "2"], ["1", "1, very unhappy"], ["na", "Not given"]), { required: true, human: true }), choice("recurring", "Is this a repeat problem?", options(["no", "No"], ["yes", "Yes"]), { required: true, human: true }), long("improvement", "What would prevent it", { requiredWhen: { field: "recurring", in: ["yes"] } })] },
  ],
  handoffs: [
    { id: "product", label: "Send to Product", detail: "Turn a repeat problem into product work", persona: "product_manager", template: "initiative" },
    { id: "defect", label: "Report a defect", detail: "Something is broken for customers", persona: "product_manager", template: "defect" },
    { id: "incident", label: "Open an incident", detail: "Several customers are affected", persona: "customer_support", template: "incident" },
  ],
};

const INCIDENT: WorkflowTemplate = {
  id: "incident", persona: "customer_support", name: "Manage an incident", icon: "pulse-outline",
  summary: "Coordinate a problem that affects several customers.",
  startsWith: "Related reports", endsWith: "Service restored, reviewed and prevention owned", outcome: "Restored and reviewed",
  stages: [
    { id: "detect", title: "Detect", purpose: "Group the reports.", exit: "Proof that more than one customer is affected, or a clear risk.",
      fields: [long("reports", "Reports and evidence", { required: true, human: true }), text("service", "Affected service", { required: true, human: true }), text("started", "When it started", { human: true })] },
    { id: "assess", title: "Assess", purpose: "Confirm severity.", exit: "A person confirms the severity.", approval: true,
      fields: [choice("severity", "Severity", PRIORITY, { required: true, human: true }), long("impact", "Customer impact", { required: true, human: true }), decide("decision", "Is it an incident?", options(["yes", "Yes"], ["no", "No, handle as normal cases"]))],
      route: { field: "decision", to: { yes: { to: "next" }, no: { to: "close", outcome: "Not an incident" } } } },
    { id: "coordinate", title: "Coordinate", purpose: "Name an owner and tell people.", exit: "One owner and a next update time.",
      draft: "Write a factual customer status update: what is affected and when the next update comes. No guessed cause or fix time.",
      fields: [text("owner", "Incident owner", { required: true, human: true }), long("plan", "Actions and who does them", { required: true, human: true }), long("message", "Customer status update", { required: true })] },
    { id: "recover", title: "Recover", purpose: "Prove the service is back.", exit: "Checked, not assumed.", approval: true,
      fields: [gate("checks", "Recovery checks", options(["restored", "Service works again"], ["customers", "Affected customers were told"])), long("evidence", "Evidence of recovery", { required: true, human: true })] },
    { id: "review", title: "Review", purpose: "Understand why, without blame.", exit: "Cause and prevention are written down and owned.",
      draft: "Draft a blameless timeline and contributing factors from the recorded facts only.",
      fields: [long("timeline", "Timeline", { required: true }), long("cause", "Cause", { required: true, human: true }), long("prevention", "Preventive actions and owners", { required: true, human: true })] },
  ],
  handoffs: [{ id: "defect", label: "Send to Product", detail: "Track the permanent fix", persona: "product_manager", template: "defect" }],
};

const ONBOARDING: WorkflowTemplate = {
  id: "onboarding", persona: "customer_support", name: "Onboard a customer", icon: "rocket-outline",
  summary: "Turn a signed deal or service request into a working setup.",
  startsWith: "A handover", endsWith: "The customer is set up and knows where to get help", outcome: "Customer onboarded",
  stages: [
    { id: "accept", title: "Accept", purpose: "Check the handover is complete.", exit: "Nothing important is missing.",
      fields: [text("customer", "Customer", { required: true, human: true }), long("scope", "Agreed scope", { required: true, human: true }), long("questions", "Open questions")] },
    { id: "plan", title: "Plan", purpose: "Agree steps and dates.", exit: "The customer knows what happens next.",
      draft: "Draft a short onboarding checklist from the agreed scope only.",
      fields: [long("steps", "Setup steps", { required: true }), date("golive", "Go-live date", { required: true }), text("owner", "Owner", { required: true, human: true })] },
    { id: "setup", title: "Set up", purpose: "Do the work.", exit: "Each step is done and checked.",
      fields: [long("done", "What was completed", { required: true, human: true }), long("issues", "Problems found", { human: true })] },
    { id: "confirm", title: "Confirm", purpose: "The customer confirms it works.", exit: "Confirmed by the customer. Anything missing goes back to setup.",
      fields: [decide("result", "Customer says", options(["working", "Working"], ["missing", "Something is missing"])), long("notes", "Notes", { requiredWhen: { field: "result", in: ["missing"] }, human: true })],
      route: { field: "result", to: { working: { to: "close", outcome: "Customer onboarded" }, missing: { to: "setup" } } } },
  ],
};

// --- Financial Advisor -------------------------------------------------------------------------

const REVIEW: WorkflowTemplate = {
  id: "client_review", persona: "finance", name: "Client review cycle", icon: "shield-checkmark-outline", startRecord: "advisor_client",
  summary: "Prepare, advise, act and document one complete client review.",
  startsWith: "A new client or a review that is due", endsWith: "Documented decisions and the next review date", outcome: "Review cycle documented",
  stages: [
    { id: "engage", title: "Engagement", purpose: "Confirm who the client is and what this review covers.", exit: "Client, responsible advisor and scope are recorded.",
      fields: [text("client", "Client", { required: true, human: true }), text("advisor", "Responsible advisor", { required: true, human: true }), long("scope", "Scope of this review", { required: true, human: true })] },
    { id: "documents", title: "Documents", purpose: "Check you hold current information.", exit: "The firm's required records are present. If not, pause and ask the client.",
      fields: [gate("held", "Records on file", options(["identity", "Identity and contact details"], ["profile", "Risk profile and circumstances"], ["statements", "Current statements"], ["agreement", "Signed engagement terms"])), long("missing", "Requested or outdated items", { human: true })] },
    { id: "goals", title: "Profile & goals", purpose: "Record what the client wants, in their words.", exit: "Goals the client has confirmed.",
      fields: [long("circumstances", "Circumstances and changes", { required: true, human: true }), long("goals", "Confirmed goals", { required: true, human: true }), text("horizon", "Time horizon and liquidity needs", { human: true })] },
    { id: "packet", title: "Meeting pack", purpose: "Prepare the agenda and questions.", exit: "You reviewed the pack and checked the report dates.", approval: true,
      draft: "Draft a neutral agenda and open questions from the recorded goals. No recommendations, predictions, products, tax or legal conclusions.",
      fields: [long("agenda", "Agenda", { required: true }), long("questions", "Questions for the client", { required: true }), gate("checked", "Before approval", options(["dates", "Report dates are current"], ["facts", "Figures match the source"]))],
      tools: [{ label: "Client book", detail: "Allocation, packet and compliance", href: "/(work)/advisor" }] },
    { id: "plan", title: "Advice", purpose: "Write your professional assessment.", exit: "Written by you. Autolink does not draft advice.", approval: true,
      fields: [long("assessment", "Assessment and assumptions", { required: true, human: true }), long("recommendation", "Your recommendation", { required: true, human: true }), long("alternatives", "Alternatives considered and risks", { required: true, human: true })] },
    { id: "decision", title: "Client decision", purpose: "Record what the client decided.", exit: "Their decision and its evidence. Changes go back to your advice.",
      fields: [decide("decision", "Client decision", options(["accepted", "Accepted"], ["changes", "Wants changes"], ["declined", "Declined"])), long("evidence", "How they confirmed it", { required: true, human: true })],
      route: { field: "decision", to: { accepted: { to: "next" }, changes: { to: "plan" }, declined: { to: "compliance" } } } },
    { id: "actions", title: "Actions", purpose: "Track what was agreed.", exit: "Each action has an owner and a date. Interlink never places trades.",
      draft: "List the agreed actions with owner and due date placeholders, using only the accepted recommendation.",
      fields: [long("actions", "Agreed actions, owners and dates", { required: true }), decide("status", "Progress", options(["done", "All complete"], ["tracked", "Open items are tracked elsewhere"])), text("where", "Where they are tracked", { requiredWhen: { field: "status", in: ["tracked"] }, human: true })],
      route: { field: "status", to: { done: { to: "next" }, tracked: { to: "next" } } } },
    { id: "compliance", title: "Compliance", purpose: "Check the file against your firm's rules.", exit: "Every required record is in place.", approval: true,
      fields: [gate("records", "File check", options(["advice", "Advice and basis recorded"], ["disclosures", "Disclosures delivered"], ["decision", "Client decision recorded"], ["fees", "Fees and conflicts disclosed"])), text("reviewer", "Reviewed by", { required: true, human: true })],
      tools: [{ label: "Compliance items", detail: "Open items for this client", href: "/(work)/advisor" }] },
    { id: "renewal", title: "Next review", purpose: "Close this cycle, not the relationship.", exit: "A next review date.",
      fields: [date("next_review", "Next review date", { required: true }), long("watch", "What to watch until then", { human: true })] },
  ],
  handoffs: [
    { id: "next", label: "Next review cycle", detail: "Start it now with the date you chose", persona: "finance", template: "client_review" },
    { id: "service", label: "Ask Operations", detail: "Send an administrative request. Only what you type is shared.", persona: "customer_support", template: "onboarding", private: true },
  ],
};

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [CAMPAIGN, DEAL, INITIATIVE, DEFECT, CASE, INCIDENT, ONBOARDING, REVIEW];

/** Older profiles may still hold the separate marketing key; both share one workspace. */
export const workflowPersona = (persona: string): string => persona === "marketing" ? "sales" : persona;
export const templatesFor = (persona: string): WorkflowTemplate[] => WORKFLOW_TEMPLATES.filter((item) => item.persona === workflowPersona(persona));
export const templateById = (id: string): WorkflowTemplate | undefined => WORKFLOW_TEMPLATES.find((item) => item.id === id);
