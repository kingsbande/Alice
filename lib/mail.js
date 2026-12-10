// One SMTP sender for SPECTRA. The address is always the deployment's own
// SMTP_USER, so nothing here can post to an arbitrary address.

const nodemailer = require("nodemailer");

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function isMailConfigured() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_APP_PASSWORD);
}

function normalizeAddress(value) {
  return typeof value === "string" ? value.trim() : "";
}

async function sendMail({ to, subject, text }) {
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_APP_PASSWORD,
    },
  });

  const result = await transporter.sendMail({
    from: process.env.SMTP_USER,
    to,
    subject,
    text,
  });
  if (Array.isArray(result.rejected) && result.rejected.length) {
    throw new Error("The recipient was rejected by the mail server.");
  }
}

module.exports = { EMAIL_PATTERN, isMailConfigured, normalizeAddress, sendMail };
