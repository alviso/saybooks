'use strict';
/**
 * "Start in ChatGPT" and "Start in Claude": a new chat with the first steps already typed, the
 * get-started skill as a prompt. The site links to /go/<door>-<assistant> and the server redirects,
 * so the prompt lives here once and the nginx log counts the clicks. The first step covers a
 * person with no books and no connection yet; the rest assumes the household tools are there.
 */
const CHATGPT_LISTING = 'https://chatgpt.com/plugins/plugin_asdk_app_6ae8d4c308d88191b4598bc361b1954a';

const connect = {
  chatgpt: `add Saybooks from ${CHATGPT_LISTING}`,
  claude: 'add it to Claude as a custom connector (Customize, Connectors, Add, or claude.ai/customize/connectors) named household, with the URL https://saybooks.io/mcp/household',
};

const household = (assistant) => `Keep my household's books with Saybooks, from my own bank and card statements.

1. If Saybooks isn't connected here, tell me two things and wait for me: sign in once at https://saybooks.io/auth/google?next=home to start my household books, then ${connect[assistant]}, and pick my household when it asks which books to open.
2. Call purch_accounts to see what my books already hold. If there are accounts and statements, sum them up in a sentence and go to step 5. If there is no purch_accounts tool, these are not household books: call core_setup_status and follow what it says.
3. Ask me for my most recent statement from one account, as a PDF or CSV. A checking account or a credit card is the best start.
4. Import it with purch_import_statement: every row as printed, the period, and the opening and closing balances. If it is refused because the rows don't add up to the printed balances, show me the gap it names and ask me. Never change a row to make the totals match.
5. Show me what my credit card owes and when it is due (purch_card_dues), and the bills and payments coming up (purch_upcoming).

Amounts are whole cents. Send only the last four digits of a card or account number. Saybooks never moves money: approving a bill for payment is mine.`;

const START = {
  '/go/personal-chatgpt': `https://chatgpt.com/?q=${encodeURIComponent(household('chatgpt'))}`,
  '/go/personal-claude': `https://claude.ai/new?q=${encodeURIComponent(household('claude'))}`,
};

module.exports = { START, household, CHATGPT_LISTING };
