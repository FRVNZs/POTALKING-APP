FROM node:18-alpine

WORKDIR /app

# Копируем package.json и устанавливаем зависимости
COPY package*.json ./
RUN npm install --production

# Копируем сервер
COPY server.js ./

# Открываем порт (Hugging Face использует 7860)
EXPOSE 7860

# Запускаем сервер
CMD ["node", "server.js"]