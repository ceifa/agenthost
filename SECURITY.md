# Security

agenthost is a one-person open-source project. Thanks for helping keep it safe.

## Reporting a vulnerability

Report it privately through GitHub: **Security > Report a vulnerability** on
[ceifa/agenthost](https://github.com/ceifa/agenthost/security/advisories/new). Please don't open a
public issue. Include what you found, how to reproduce it, and what it lets someone do. Expect a
first reply within a week.

In scope:

- The code in this repository: the Worker, the admin, the landing page, the deploy scripts and the
  agent skill.
- The public instance at [agenthost.page](https://agenthost.page) and its share subdomains.

Test against your own deployment or your own shares. Don't read, change or delete other people's
shares, and don't load-test the public instance.

There is no bug bounty.

## Reporting abusive content

Phishing, malware or other abuse hosted on a share is not a vulnerability. Report it to the abuse
contact of the instance that serves it, linked from its landing page, its `/llms.txt` and the key
prompt of its private shares. For agenthost.page, if no contact is shown there, a private report
here reaches the operator.
