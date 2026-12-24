import { boolean, integer, pgTable, text } from "drizzle-orm/pg-core";
import { ms } from "../columns";

export const instanceSettings = pgTable("instance_settings", {
    id: text("id").primaryKey(),
    smtpHost: text("smtp_host").notNull().default(""),
    smtpPort: integer("smtp_port").notNull().default(587),
    smtpSecure: boolean("smtp_secure").notNull().default(false),
    smtpUser: text("smtp_user").notNull().default(""),
    smtpPasswordEnc: text("smtp_password_enc"),
    mailFrom: text("mail_from").notNull().default(""),
    updatedAt: ms("updated_at").notNull(),
    updatedBy: text("updated_by").notNull(),
});
