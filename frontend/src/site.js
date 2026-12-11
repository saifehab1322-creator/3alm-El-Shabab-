/* بيانات التواصل وروابط الصفحات القانونية — مكان واحد فقط.
   أي تعديل هنا يظهر تلقائيًا في الفوتر وصفحات: تواصل معنا، الشروط والأحكام، سياسة الخصوصية، سياسة الاسترداد. */
export const SITE = {
  email: 'support@3almelshabab.com',
  phones: [
    { display: '+20 112 470 1593', tel: '+201124701593' },
    { display: '+20 103 059 4939', tel: '+201030594939' }
  ],
  address: { ar: 'سوهاج، مصر', en: 'Sohag, Egypt' }
};

export const mailto = () => 'mailto:' + SITE.email;
