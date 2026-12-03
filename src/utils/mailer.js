const nodemailer = require('nodemailer');
const config = require('../config');

let transport = null;
if (config.smtp.host) {
  transport = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
  });
}

/** Send an email, or print it to the console when SMTP is not configured (local dev). */
async function sendMail({ to, subject, text }) {
  if (!transport) {
    console.log(`\n--- email (SMTP not configured) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n----------------------------------\n`);
    return { delivered: false };
  }
  await transport.sendMail({ from: config.smtp.from, to, subject, text });
  return { delivered: true };
}

function inviteEmail({ name, email, password, companyName, role }) {
  const loginUrl = `${config.clientOrigin}/login`;
  return {
    to: email,
    subject: `You've been invited to ${companyName} on Workhub`,
    text: `Hi ${name},\n\nYou've been added to ${companyName} as ${role === 'admin' ? 'Company Admin' : 'a team member'}.\n\nSign in: ${loginUrl}\nEmail: ${email}\nTemporary password: ${password}\n\nYou'll be asked to choose a new password after signing in.\n`,
  };
}

module.exports = { sendMail, inviteEmail };
